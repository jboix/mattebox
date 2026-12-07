/**
 * A scrub that goes forward, back one slot, and forward again, on a real
 * media element. Its I-frames reach the buffer out of presentation order:
 * the frame of the last position starts two frame lengths after the frame
 * appended before it, and the buffer holds the frame between the two.
 * Firefox then files the new frame ahead of the one between, and the seek
 * to it never ends, unless the new frame starts a coded frame group.
 *
 * The stream is eight 6 s slots built from the committed fixture segment. A
 * slot is longer than the 4 s a scrub buffers ahead, so each position
 * fetches the frame of its own slot and no other. The stream is longer than
 * the 30 s normal playback buffers ahead, so the media source stays open.
 *
 * Not in WebKit: the WebKit that Playwright ships keeps an I-frame in the
 * buffer for one frame period, whatever its fragment says, so a position
 * inside a slot has no frame there and its seek does not end on one.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { server } from 'vitest/browser';
import { mattebox } from '../../../src/index.js';
import hlsCmaf from '../../../src/protocols/hls-cmaf/index.js';
import trickPlay from '../../../src/stages/trick-play/index.js';
import { pickVideoProfile, waitFor } from './helpers.js';
import { SLOT_SECONDS, slottedHls } from './slotted-hls.js';

const profile = pickVideoProfile();
const SLOTS = 8;

let stop: (() => Promise<void>) | null = null;

afterEach(async () => {
  await stop?.();
  stop = null;
});

describe('a scrub that goes back one slot and forward again', () => {
  it.runIf(profile !== null && server.browser !== 'webkit')(
    'ends the seek to the last position, whose frame lands after the frame two slots before it',
    async () => {
      if (profile === null) return;
      const el = document.createElement('video');
      el.muted = true;
      document.body.appendChild(el);
      const source = await slottedHls(profile, SLOTS);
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
      await waitFor(() => el.currentTime > 0.2, 'playback to start', 20_000);
      // The scrub starts with the buffer goal filled, so no append of the
      // normal track is in progress when the tracks switch.
      const filled = (): boolean => {
        const video = engine.stats.snapshot().buffers.get('sb:video');
        const last = video?.ranges[video.ranges.length - 1];
        return video?.pendingAppends === 0 && last !== undefined && last.end > 5 * SLOT_SECONDS;
      };
      await waitFor(filled, 'the first six segments to land', 20_000);

      trick.scrubStart();
      // Forward to slot 3, back to slot 2, forward to slot 4, a rest on each.
      const visited = [3, 2, 4];
      for (const slot of visited) {
        const time = slot * SLOT_SECONDS + 1;
        trick.scrubTo(time);
        await waitFor(
          () => !el.seeking && Math.abs(el.currentTime - time) < 0.1 && el.readyState >= 2,
          `the seek to slot ${slot} to end on its frame`,
          10_000,
        );
      }

      // The I-frames the buffer received, in order: the one under the
      // playhead when the scrub began, then one for each position.
      const landed = engine.stats
        .trace()
        .flatMap(({ msg }) =>
          msg.type === 'SEGMENT_LOADED' && msg.seq >= 0 && /trick|iframe/i.test(msg.trackId)
            ? [msg.seq]
            : [],
        );
      expect(landed.slice(-3)).toEqual(visited);

      trick.scrubEnd();
      const from = 4 * SLOT_SECONDS + 1;
      await waitFor(() => !el.paused && el.currentTime > from + 0.2, 'playback to go on', 20_000);
      expect(engine.error).toBeNull();
    },
    60_000,
  );
});
