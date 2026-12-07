/**
 * What follows a removal of the whole buffer, on a real media element. A
 * switch to or from an I-frame track removes everything and restarts the
 * decoder with a seek. The removal waits in the queue behind an append in
 * progress, and two things must not run ahead of it.
 *
 * The seek: one written before the removal finds the content that is
 * about to go. Chromium reads from it, and then does not end the seek on
 * the key frame that replaces it, although the frame holds the position.
 *
 * The end of the stream: the reducer decides it on the ranges of the last
 * updateend. Applied after the removal, it ends the stream on an empty
 * buffer and sets the duration to the highest buffered end, 0 (W3C Media
 * Source Extensions, end of stream algorithm). Firefox does so, and a
 * seek then has nowhere to go.
 */
import { describe, expect, it } from 'vitest';
import { server } from 'vitest/browser';
import type { Effect } from '../../../src/index.js';
import type { Stack } from './helpers.js';
import {
  attachAndOpen,
  createBufferAndWait,
  createStack,
  pickVideoProfile,
  waitFor,
} from './helpers.js';
import { SLOT_SECONDS, slottedHls } from './slotted-hls.js';

const profile = pickVideoProfile();
const SB = 'sb:video';
const SLOTS = 6;
const FLUSH = { kind: 'remove', sbId: SB, start: 0, end: Number.POSITIVE_INFINITY } as const;

/** Runs the effects and waits until `count` more buffer operations ended. */
async function run(stack: Stack, effects: Effect[], count = effects.length): Promise<void> {
  const before = stack.facts('SOURCEBUFFER_UPDATEEND').length;
  stack.runner.run(effects);
  await waitFor(
    () => stack.facts('SOURCEBUFFER_UPDATEEND').length === before + count,
    'the buffer operations to end',
  );
}

/** A video buffer that holds the first `filled` slots of a six slot stream. */
async function buffered(filled: number) {
  if (profile === null) throw new Error('no playable video profile');
  const media = await slottedHls(profile, SLOTS);
  const stack = createStack();
  document.body.appendChild(stack.el);
  await attachAndOpen(stack);
  await createBufferAndWait(stack, SB, profile.type);
  stack.runner.run([{ kind: 'setDuration', seconds: SLOTS * SLOT_SECONDS }]);
  await run(stack, [
    { kind: 'append', sbId: SB, data: media.init },
    ...Array.from({ length: filled }, (_, slot) => ({
      kind: 'append' as const,
      sbId: SB,
      data: media.segment(slot),
    })),
  ]);
  const stop = (): void => {
    stack.controller.detach();
    stack.el.remove();
  };
  return { stack, media, stop };
}

describe.runIf(profile !== null)('a removal of the whole buffer', () => {
  // Not in WebKit: the WebKit that Playwright ships ends no seek on a lone
  // key frame.
  it.skipIf(server.browser === 'webkit')(
    'restarts the decoder when it ends, behind an append in progress',
    async () => {
      const { stack, media, stop } = await buffered(SLOTS - 1);
      const { el } = stack;
      await el.play();
      await waitFor(() => el.currentTime > 0.2, 'playback to start');
      el.pause();
      const time = 3 * SLOT_SECONDS + 1;
      let seeks = 0;
      el.addEventListener('seeking', () => {
        seeks += 1;
      });

      // The last segment is still being appended when a scrub seeks and
      // the tracks switch. One key frame follows, in the slot of the seek.
      stack.runner.run([{ kind: 'append', sbId: SB, data: media.segment(SLOTS - 1) }]);
      el.currentTime = time;
      await run(
        stack,
        [
          { ...FLUSH, restart: true },
          { kind: 'append', sbId: SB, data: media.init },
          { kind: 'append', sbId: SB, data: media.keyFrame(3), group: true },
        ],
        4,
      );

      await waitFor(
        () => !el.seeking && el.currentTime === time && el.readyState >= 2,
        'the seek to end on the key frame',
      );
      // The seek written during the append, then the restart.
      expect(seeks).toBe(2);
      stop();
    },
  );

  it('keeps an end of stream decided before it from the emptied buffer', async () => {
    const { stack, stop } = await buffered(SLOTS);
    const { el } = stack;
    stack.runner.run([{ kind: 'endOfStream' }]);
    await waitFor(() => stack.controller.readyState() === 'ended', 'the source to end');
    expect(el.duration).toBeCloseTo(SLOTS * SLOT_SECONDS, 0);

    // The removal reopens the source. The end arrives while it runs, as
    // the reducer emits it on the ranges from before the removal.
    await run(stack, [FLUSH, { kind: 'endOfStream' }], 1);
    expect(el.buffered.length).toBe(0);
    expect(stack.controller.readyState()).toBe('open');
    expect(el.duration).toBeCloseTo(SLOTS * SLOT_SECONDS, 0);
    stop();
  });
});
