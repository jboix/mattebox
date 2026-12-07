/**
 * The start of a scrub at two moments that used to leave it without a
 * picture, on a real media element.
 *
 * While a segment of the normal track is being appended: the removal of
 * the normal frames waits for that append. A seek written before the
 * removal ends finds the frames that are about to go, and the browser does
 * not end it on the I-frame that replaces them. The engine seeks again
 * when the removal ends.
 *
 * On a stream that is buffered to its end: its media source has ended, and
 * the removal reopens it. Ended again on the empty buffer, the stream has
 * a duration of 0 in Firefox, and the first position of the scrub is
 * clamped to it.
 *
 * The stream holds 6 s slots built from the committed fixture segment.
 *
 * Not in WebKit: the WebKit that Playwright ships keeps an I-frame in the
 * buffer for one frame period, whatever its fragment says, so a position
 * inside a slot has no frame there and its seek does not end on one.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { server } from 'vitest/browser';
import type { TraceEntry } from '../../../src/index.js';
import { mattebox } from '../../../src/index.js';
import hlsCmaf from '../../../src/protocols/hls-cmaf/index.js';
import trickPlay from '../../../src/stages/trick-play/index.js';
import { pickVideoProfile, waitFor } from './helpers.js';
import { SLOT_SECONDS, slottedHls } from './slotted-hls.js';

const profile = pickVideoProfile();
const runs = profile !== null && server.browser !== 'webkit';

let stop: (() => Promise<void>) | null = null;

afterEach(async () => {
  await stop?.();
  stop = null;
});

/** An engine with the trick-play stage, loading a stream of `slots` slots into a new element. */
async function playing(slots: number) {
  if (profile === null) throw new Error('no playable video profile');
  const el = document.createElement('video');
  el.muted = true;
  document.body.appendChild(el);
  const source = await slottedHls(profile, slots);
  const engine = mattebox({
    stages: [hlsCmaf(), trickPlay()],
    transport: { fetchImpl: source.fetchImpl },
    config: { traceCapacity: 4000 },
  });
  stop = async () => {
    await engine.detach();
    el.remove();
  };
  await engine.attach(el);
  const trick = engine.trick;
  if (trick === undefined) throw new Error('no trick-play stage');
  engine.load(source.url);
  void el.play().catch(() => undefined);
  return { el, engine, trick };
}

describe('a scrub that starts while a segment of the normal track is appended', () => {
  /** Runs `start` in the turn that hands the sixth segment to the buffer. */
  async function duringAppend(
    start: (trick: { scrubStart(): void; scrubTo(time: number): void }) => void,
  ) {
    const { el, engine, trick } = await playing(8);
    let started = false;
    engine.on('trace', (entry) => {
      const { msg } = entry as TraceEntry;
      if (started || msg.type !== 'SEGMENT_LOADED' || msg.seq !== 5) return;
      // After the turn, when its append effect has run.
      queueMicrotask(() => {
        if (engine.stats.snapshot().buffers.get('sb:video')?.pendingAppends !== 1) return;
        started = true;
        start(trick);
      });
    });
    await waitFor(() => started, 'the sixth segment to reach the buffer', 20_000);
    return { el, engine, trick };
  }

  it.runIf(runs)(
    'shows the frame under the playhead',
    async () => {
      const { el, engine } = await duringAppend((trick) => trick.scrubStart());
      await waitFor(
        () => !el.seeking && el.readyState >= 2,
        'the seek at the playhead to end on its frame',
        10_000,
      );
      expect(el.currentTime).toBeLessThan(SLOT_SECONDS);
      expect(engine.error).toBeNull();
    },
    60_000,
  );

  it.runIf(runs)(
    'ends the seek to a first position given in the same turn',
    async () => {
      const time = 3 * SLOT_SECONDS + 1;
      const { el, engine, trick } = await duringAppend((api) => {
        api.scrubStart();
        api.scrubTo(time);
      });
      await waitFor(
        () => !el.seeking && Math.abs(el.currentTime - time) < 0.1 && el.readyState >= 2,
        'the seek to slot 3 to end on its frame',
        10_000,
      );

      trick.scrubEnd();
      await waitFor(() => !el.paused && el.currentTime > time + 0.2, 'playback to go on', 20_000);
      expect(engine.error).toBeNull();
    },
    60_000,
  );
});

describe('a scrub that starts on a stream buffered to its end', () => {
  it.runIf(runs)(
    'keeps the duration, and ends the seek to its first position',
    async () => {
      const slots = 6;
      const { el, engine, trick } = await playing(slots);
      await waitFor(() => el.currentTime > 0.2, 'playback to start', 20_000);
      // The last segment landed and the kernel ended the stream.
      const ended = (): boolean =>
        engine.stats.trace().some((entry) => entry.effects.some((e) => e.kind === 'endOfStream'));
      await waitFor(ended, 'the stream to end', 20_000);
      const duration = slots * SLOT_SECONDS;
      expect(el.duration).toBeCloseTo(duration, 0);
      const durations: number[] = [];
      el.addEventListener('durationchange', () => durations.push(el.duration));

      const time = 3 * SLOT_SECONDS + 1;
      trick.scrubStart();
      trick.scrubTo(time);
      await waitFor(
        () => !el.seeking && Math.abs(el.currentTime - time) < 0.1 && el.readyState >= 2,
        'the seek to slot 3 to end on its frame',
        10_000,
      );
      expect(durations.filter((seconds) => Math.abs(seconds - duration) > 0.5)).toEqual([]);
      expect(engine.error).toBeNull();
    },
    60_000,
  );
});
