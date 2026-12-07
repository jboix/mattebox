/**
 * The parser reset before an append that starts a coded frame group, on a
 * stand-in SourceBuffer that records its calls. `abort()` throws an
 * InvalidStateError after endOfStream and on a buffer removed from its
 * media source (W3C Media Source Extensions, `SourceBuffer.abort()`), and
 * it cuts an append that is still running, so each of those is a case. A
 * write of the timestamp offset reopens an ended source.
 */
import { describe, expect, it } from 'vitest';
import type { Fact } from '../../../src/index.js';
import { createAppendQueue } from '../../../src/kernel/append-queue.js';

type SourceState = 'open' | 'ended' | 'removed';

/** A SourceBuffer that keeps `updating` until `finish()` and names every call. */
function standIn(source: SourceState = 'open') {
  const calls: string[] = [];
  const listeners = new Map<string, () => void>();
  const invalid = () => new DOMException('not open', 'InvalidStateError');
  const sb = {
    updating: false,
    buffered: { length: 0 },
    addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
    abort() {
      // An abort while an append runs would cut it; the calls show it.
      calls.push(sb.updating ? 'abort while updating' : 'abort');
      if (source !== 'open') throw invalid();
    },
    get timestampOffset() {
      return 0;
    },
    /** A write reopens an ended source, as an append does. */
    set timestampOffset(_offset: number) {
      if (source === 'removed') throw invalid();
      calls.push('offset');
      source = 'open';
    },
    appendBuffer(data: ArrayBuffer) {
      if (source === 'removed') throw invalid();
      // An append reopens an ended source.
      source = 'open';
      calls.push(`append ${data.byteLength}`);
      sb.updating = true;
    },
  };
  const facts: Fact[] = [];
  const queue = createAppendQueue('sb:video', sb as unknown as SourceBuffer, {
    absorb: (fact) => facts.push(fact),
    onQuota: () => undefined,
    onIdle: () => undefined,
  });
  return {
    calls,
    facts,
    queue,
    /** The append in progress ends. */
    finish() {
      sb.updating = false;
      listeners.get('updateend')?.();
    },
  };
}

const bytes = (length: number) => new ArrayBuffer(length);

describe('an append that starts a coded frame group', () => {
  it('resets the parser first, and a plain append does not', () => {
    const { calls, queue, finish } = standIn();
    queue.enqueue({ op: 'append', data: bytes(1) });
    finish();
    queue.enqueue({ op: 'append', data: bytes(2), group: true });
    finish();
    queue.enqueue({ op: 'append', data: bytes(3) });
    expect(calls).toEqual(['append 1', 'abort', 'append 2', 'append 3']);
  });

  it('waits for the append before it to end, so the reset cuts nothing', () => {
    const { calls, queue, finish } = standIn();
    queue.enqueue({ op: 'append', data: bytes(1) });
    queue.enqueue({ op: 'append', data: bytes(2), group: true });
    expect(calls).toEqual(['append 1']);
    finish();
    expect(calls).toEqual(['append 1', 'abort', 'append 2']);
  });

  it('reopens the source after endOfStream, where the reset throws, and resets then', () => {
    const { calls, facts, queue, finish } = standIn('ended');
    queue.enqueue({ op: 'append', data: bytes(1), group: true });
    finish();
    queue.enqueue({ op: 'append', data: bytes(2), group: true });
    expect(calls).toEqual(['abort', 'offset', 'abort', 'append 1', 'abort', 'append 2']);
    expect(facts.filter((fact) => fact.type === 'SOURCEBUFFER_ERROR')).toEqual([]);
  });

  it('ends the queue without an error on a buffer removed from its media source', () => {
    const { calls, facts, queue } = standIn('removed');
    queue.enqueue({ op: 'append', data: bytes(1), group: true });
    queue.enqueue({ op: 'append', data: bytes(2), group: true });
    expect(calls).toEqual(['abort']);
    expect(facts).toEqual([]);
    expect(queue.idle()).toBe(false);
  });
});
