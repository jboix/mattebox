/**
 * I-frames that reach a SourceBuffer out of presentation order, on a real
 * media element. The frame of slot 3 lands after the frame of slot 1 while
 * the buffer holds the frame of slot 2. It starts two frame lengths after
 * the frame appended last, which is no gap by the coded frame processing
 * rule (W3C Media Source Extensions), and Firefox files it right behind
 * that frame, ahead of the one between. A seek to it then never ends. An
 * append that starts a coded frame group resets the parser first, also
 * after endOfStream, where `abort()` alone throws.
 *
 * Not in WebKit: the WebKit that Playwright ships ends no seek on a lone
 * key frame, in whatever order the frames land.
 */
import { describe, expect, it } from 'vitest';
import { server } from 'vitest/browser';
import { writeMediaSegment } from '../../../src/containers/fmp4/writer.js';
import { fragmentSamples, trexDefaults } from '../../../src/containers/mp4-box/index.js';
import type { Effect } from '../../../src/index.js';
import type { Stack } from './helpers.js';
import {
  attachAndOpen,
  createBufferAndWait,
  createStack,
  fixture,
  pickVideoProfile,
  waitFor,
} from './helpers.js';

const profile = server.browser === 'webkit' ? null : pickVideoProfile();
const SB = 'sb:video';
const SLOT_SECONDS = 6;
const TIMESCALE = 15360;

/** The key frame of the fixture segment at the start of `slot`, lasting the slot. */
async function keyFrame(init: ArrayBuffer, name: string, slot: number): Promise<ArrayBuffer> {
  const data = new Uint8Array(await fixture(name));
  const traf = fragmentSamples(data, trexDefaults(new Uint8Array(init)))[0];
  const key = traf?.samples[0];
  if (traf === undefined || key === undefined) throw new Error('the fixture holds no samples');
  return writeMediaSegment(slot + 1, [
    {
      trackId: traf.trackId,
      baseMediaDecodeTime: slot * SLOT_SECONDS * TIMESCALE,
      samples: [
        {
          data: data.subarray(key.offset, key.offset + key.size),
          duration: SLOT_SECONDS * TIMESCALE,
          cts: key.cts,
          isKeyframe: true,
        },
      ],
    },
  ]).slice().buffer as ArrayBuffer;
}

/** Runs the effects and waits until the buffer is idle again. */
async function run(stack: Stack, effects: Effect[]): Promise<void> {
  const before = stack.facts('SOURCEBUFFER_UPDATEEND').length;
  const appends = effects.filter((effect) => effect.kind === 'append').length;
  stack.runner.run(effects);
  await waitFor(
    () => stack.facts('SOURCEBUFFER_UPDATEEND').length === before + appends,
    'the appends to end',
  );
}

/** A video buffer that holds the frames of slots 2 and 1, appended in that order. */
async function slotsTwoAndOne(): Promise<{ stack: Stack; third: ArrayBuffer }> {
  if (profile === null) throw new Error('no playable video profile');
  const init = await fixture(profile.init);
  const stack = createStack();
  await attachAndOpen(stack);
  await createBufferAndWait(stack, SB, profile.type);
  await run(stack, [
    { kind: 'append', sbId: SB, data: init },
    { kind: 'append', sbId: SB, data: await keyFrame(init, profile.seg, 2), group: true },
    { kind: 'append', sbId: SB, data: await keyFrame(init, profile.seg, 1), group: true },
  ]);
  return { stack, third: await keyFrame(init, profile.seg, 3) };
}

/** Seeks to the frame of slot 3 and waits for the seek to end on it. */
async function seekToThird({ el }: Stack): Promise<void> {
  const time = 3 * SLOT_SECONDS + 1;
  el.currentTime = time;
  await waitFor(
    () => !el.seeking && el.currentTime === time && el.readyState >= 2,
    'the seek to the frame of slot 3 to end',
  );
}

describe.runIf(profile !== null)('I-frames appended out of presentation order', () => {
  it('a seek ends on a frame that lands two slots after the frame appended last', async () => {
    const { stack, third } = await slotsTwoAndOne();
    await run(stack, [{ kind: 'append', sbId: SB, data: third, group: true }]);
    await seekToThird(stack);
    expect(stack.facts('SOURCEBUFFER_ERROR')).toHaveLength(0);
    stack.controller.detach();
  });

  it('and on one that lands after endOfStream, where the append reopens the source', async () => {
    const { stack, third } = await slotsTwoAndOne();
    stack.runner.run([{ kind: 'endOfStream' }]);
    await waitFor(() => stack.controller.readyState() === 'ended', 'the source to end');
    await run(stack, [{ kind: 'append', sbId: SB, data: third, group: true }]);
    expect(stack.controller.readyState()).toBe('open');
    await seekToThird(stack);
    expect(stack.facts('SOURCEBUFFER_ERROR')).toHaveLength(0);
    stack.controller.detach();
  });
});
