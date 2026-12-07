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
import { writeMediaSegment } from '../../../src/containers/fmp4/writer.js';
import { fragmentSamples, trexDefaults } from '../../../src/containers/mp4-box/index.js';
import { mattebox } from '../../../src/index.js';
import hlsCmaf from '../../../src/protocols/hls-cmaf/index.js';
import trickPlay from '../../../src/stages/trick-play/index.js';
import type { VideoProfile } from './helpers.js';
import { fixture, pickVideoProfile, waitFor } from './helpers.js';

const profile = pickVideoProfile();
const ORIGIN = 'https://scrub-back.test';
const SLOTS = 8;
const SLOT_SECONDS = 6;
/** The fixture segment holds 2 s; each sample lasts three times as long here. */
const STRETCH = 3;
const TIMESCALE = 15360;

/**
 * Answers the playlists and the media of the stream from memory. `seg-N`
 * is the fixture segment moved to slot N, and `key-N` its key frame alone,
 * one frame long, as the byte range of an I-frame playlist holds it.
 */
async function slottedHls(video: VideoProfile) {
  const init = new Uint8Array(await fixture(video.init));
  const data = new Uint8Array(await fixture(video.seg));
  const traf = fragmentSamples(data, trexDefaults(init))[0];
  if (traf === undefined) throw new Error('the fixture segment holds no samples');
  const samples = traf.samples.map((sample) => ({
    data: data.subarray(sample.offset, sample.offset + sample.size),
    duration: sample.duration * STRETCH,
    cts: sample.cts * STRETCH,
    isKeyframe: sample.isKeyframe,
  }));
  const media = (slot: number, kept: typeof samples): ArrayBuffer =>
    writeMediaSegment(slot + 1, [
      {
        trackId: traf.trackId,
        baseMediaDecodeTime: slot * SLOT_SECONDS * TIMESCALE,
        samples: kept,
      },
    ]).slice().buffer as ArrayBuffer;
  const codecs = /codecs="([^"]+)"/.exec(video.type)?.[1] ?? '';
  const map = new URL(`../../fixtures/segments/${video.init}`, import.meta.url).href;
  const playlist = (name: string, iframes: boolean) =>
    [
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      `#EXT-X-TARGETDURATION:${SLOT_SECONDS}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      ...(iframes ? ['#EXT-X-I-FRAMES-ONLY'] : []),
      `#EXT-X-MAP:URI="${map}"`,
      ...Array.from({ length: SLOTS }, (_, slot) => `#EXTINF:${SLOT_SECONDS}.0,\n${name}-${slot}`),
      '#EXT-X-ENDLIST',
      '',
    ].join('\n');
  const texts = new Map([
    [
      'master.m3u8',
      [
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        `#EXT-X-STREAM-INF:BANDWIDTH=500000,CODECS="${codecs}",RESOLUTION=320x180`,
        'media.m3u8',
        `#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=50000,CODECS="${codecs}",RESOLUTION=320x180,URI="iframes.m3u8"`,
        '',
      ].join('\n'),
    ],
    ['media.m3u8', playlist('seg', false)],
    ['iframes.m3u8', playlist('key', true)],
  ]);
  return {
    url: `${ORIGIN}/master.m3u8`,
    fetchImpl(url: string, request: RequestInit): Promise<Response> {
      const name = url.startsWith(`${ORIGIN}/`) ? url.slice(ORIGIN.length + 1) : '';
      const text = texts.get(name);
      if (text !== undefined) {
        const headers = { 'Content-Type': 'application/vnd.apple.mpegurl' };
        return Promise.resolve(new Response(text, { status: 200, headers }));
      }
      const [kind, slot] = name.split('-');
      if (kind === 'seg') return Promise.resolve(new Response(media(Number(slot), samples)));
      if (kind === 'key') {
        return Promise.resolve(new Response(media(Number(slot), samples.slice(0, 1))));
      }
      return fetch(url, request);
    },
  };
}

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
      const source = await slottedHls(profile);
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
