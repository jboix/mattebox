/**
 * What the kernel does with a response of an I-frame track. A scrub appends
 * I-frames in the order the pointer visits their slots, and Firefox files a
 * frame that starts two frame lengths after the frame appended last right
 * behind that one: a seek to it never ends when the buffer holds a frame
 * between the two. Each I-frame segment therefore starts a coded frame
 * group. An I-frame is also a few kilobytes, so the time of its response
 * says nothing about the rate of the link.
 */
import { describe, expect, it } from 'vitest';
import type { Effect, InflightRequest, KernelState, Presentation } from '../../../src/index.js';
import { createReducer, initialState } from '../../../src/kernel/reducer.js';
import { deepFreeze, vodFixture } from './helpers.js';

const reduce = createReducer([], undefined, { decodable: () => true });

/** The VOD fixture with an I-frame track of ten 2 s slots beside the video. */
const withTrick: Presentation = {
  ...vodFixture,
  periods: vodFixture.periods.map((period) => ({
    ...period,
    tracks: [
      ...period.tracks,
      {
        id: 't',
        contentType: 'video',
        role: 'trick',
        mimeType: 'video/mp4',
        protection: null,
        renditions: [
          {
            id: 't-1',
            bitrate: 100_000,
            width: 640,
            height: 360,
            codecs: 'avc1.64001f',
            mimeType: 'video/mp4',
            segments: Array.from({ length: 10 }, (_, seq) => ({
              seq,
              start: seq * 2,
              duration: 2,
              url: `https://cdn.example/t1/${seq}.m4s`,
            })),
          },
        ],
      },
    ],
  })),
};

/** The estimate before the response under test: 5 Mbit/s on both averages. */
const MEASURED = { throughputEwma: 5_000_000, throughputFastEwma: 5_000_000 };

/** Ready with `shown` as the video track, both buffers set up, nothing in flight. */
function showing(shown: 't' | 'v'): KernelState {
  let state = initialState();
  [state] = reduce(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
  [state] = reduce(state, { type: 'LOAD', url: 'https://cdn.example/master.m3u8' });
  [state] = reduce(state, { type: 'MANIFEST_LOADED', presentation: withTrick });
  if (shown === 't') [state] = reduce(state, { type: 'SELECT_TRACK', trackId: 't', apply: 'now' });
  expect(state.tracks.active.get('video')).toBe(shown);
  return {
    ...state,
    lifecycle: { phase: 'ready' },
    stats: MEASURED,
    scheduling: { ...state.scheduling, inflight: new Map() },
    buffers: new Map([
      ['sb:video', { codecs: 'avc1', ranges: [], pendingAppends: 0, initFor: `${shown}-1` }],
      ['sb:audio', { codecs: 'mp4a', ranges: [], pendingAppends: 0, initFor: 'a-1' }],
    ]),
  };
}

type Kind = 'iframe' | 'iframe-init' | 'video' | 'audio';

/** One request in flight, as the scheduler records it. */
function request(kind: Kind, more: Partial<InflightRequest> = {}): InflightRequest {
  const video = kind !== 'audio';
  const trackId = kind === 'audio' ? 'a' : kind === 'video' ? 'v' : 't';
  const seq = kind === 'iframe-init' ? -1 : 1;
  return {
    token: `t1:${trackId}:${seq}`,
    trackId,
    seq,
    url: `https://cdn.example/${trackId}/${seq}.m4s`,
    renditionId: `${trackId}-1`,
    sbId: video ? 'sb:video' : 'sb:audio',
    ...(seq < 0 ? {} : { segmentStart: 2, segmentDuration: 2 }),
    ...more,
  };
}

/**
 * The response of `inflight` arrives: 40 kB in 400 ms for an I-frame, as a
 * slow origin answers one, and 1 MB in 1 s for anything else.
 */
function respond(
  state: KernelState,
  inflight: InflightRequest,
): readonly [KernelState, readonly Effect[]] {
  const size = inflight.trackId === 't' ? 40_000 : 1_000_000;
  const waiting: KernelState = {
    ...state,
    scheduling: { ...state.scheduling, inflight: new Map([[inflight.token, inflight]]) },
  };
  return reduce(deepFreeze(structuredClone(waiting)), {
    type: 'SEGMENT_LOADED',
    trackId: inflight.trackId,
    seq: inflight.seq,
    token: inflight.token,
    bytes: new ArrayBuffer(16),
    rtt: inflight.trackId === 't' ? 400 : 1000,
    size,
  });
}

function appends(effects: readonly Effect[]) {
  return effects.filter((effect) => effect.kind === 'append');
}

describe('the append of a response while an I-frame track shows', () => {
  it('an I-frame segment starts a coded frame group', () => {
    const [, effects] = respond(showing('t'), request('iframe'));
    expect(appends(effects)).toEqual([
      { kind: 'append', sbId: 'sb:video', data: expect.any(ArrayBuffer), group: true },
    ]);
  });

  it('the init segment of the I-frame track does not', () => {
    const [, effects] = respond(showing('t'), request('iframe-init'));
    expect(appends(effects)).toEqual([
      { kind: 'append', sbId: 'sb:video', data: expect.any(ArrayBuffer) },
    ]);
  });

  it('the rest of a chunked I-frame segment does not: its head is in the buffer', () => {
    const [, effects] = respond(showing('t'), request('iframe', { chunked: true }));
    expect(appends(effects)).toEqual([
      { kind: 'append', sbId: 'sb:video', data: expect.any(ArrayBuffer) },
    ]);
  });

  it('an audio segment beside the I-frame track does not', () => {
    const [, effects] = respond(showing('t'), request('audio'));
    expect(appends(effects)).toEqual([
      { kind: 'append', sbId: 'sb:audio', data: expect.any(ArrayBuffer) },
    ]);
  });

  it('a segment of the normal video track does not', () => {
    const [, effects] = respond(showing('v'), request('video'));
    expect(appends(effects)).toEqual([
      { kind: 'append', sbId: 'sb:video', data: expect.any(ArrayBuffer) },
    ]);
  });
});

describe('the throughput estimate around a scrub', () => {
  it('an I-frame response adds no sample', () => {
    // 40 kB in 400 ms would read as 800 kbit/s on a link that carries 5 Mbit/s.
    const [next] = respond(showing('t'), request('iframe'));
    expect(next.stats).toEqual(MEASURED);
  });

  it('an audio segment beside the I-frame track adds none, as beside the normal track', () => {
    const [next] = respond(showing('t'), request('audio'));
    expect(next.stats).toEqual(MEASURED);
  });

  it('a segment of the normal video track adds one once the scrub ended', () => {
    const [back] = reduce(showing('t'), { type: 'SELECT_TRACK', trackId: 'v', apply: 'now' });
    expect(back.tracks.active.get('video')).toBe('v');
    // 1 MB in 1 s is 8 Mbit/s, weighed in at 0.2 and at 0.6.
    const [next] = respond(back, request('video'));
    expect(next.stats.throughputEwma).toBeCloseTo(5_600_000);
    expect(next.stats.throughputFastEwma).toBeCloseTo(6_800_000);
  });
});
