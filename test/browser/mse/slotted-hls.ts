/**
 * An on demand HLS stream with an I-frame playlist, answered from memory.
 * Each slot lasts 6 s and holds the committed fixture segment, its samples
 * three times as long. A slot is longer than the 4 s a scrub buffers
 * ahead, so a scrub position fetches the I-frame of its own slot and no
 * other.
 */
import { writeMediaSegment } from '../../../src/containers/fmp4/writer.js';
import { fragmentSamples, trexDefaults } from '../../../src/containers/mp4-box/index.js';
import type { VideoProfile } from './helpers.js';
import { fixture } from './helpers.js';

const ORIGIN = 'https://slotted.test';
export const SLOT_SECONDS = 6;
/** The fixture segment holds 2 s; each sample lasts three times as long here. */
const STRETCH = 3;
const TIMESCALE = 15360;

/**
 * Answers the playlists and the media of the stream from memory. `seg-N`
 * is the fixture segment moved to slot N, and `key-N` its key frame alone,
 * one frame long, as the byte range of an I-frame playlist holds it.
 * `segment` and `keyFrame` give the same media to a test that appends by
 * itself; that key frame lasts its slot, as the engine appends one.
 */
export async function slottedHls(video: VideoProfile, slots: number) {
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
      ...Array.from({ length: slots }, (_, slot) => `#EXTINF:${SLOT_SECONDS}.0,\n${name}-${slot}`),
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
  const first = samples[0];
  if (first === undefined) throw new Error('the fixture segment holds no samples');
  return {
    url: `${ORIGIN}/master.m3u8`,
    init: init.slice().buffer as ArrayBuffer,
    segment: (slot: number) => media(slot, samples),
    keyFrame: (slot: number) => media(slot, [{ ...first, duration: SLOT_SECONDS * TIMESCALE }]),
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
