/**
 * The ranges the kernel keeps for a buffer while an I-frame track shows. An
 * I-frame lasts its whole slot, and Firefox reports two ranges that lie one
 * frame length apart as one: a slot that no append filled reads as
 * buffered. Measured on Apple's fMP4 example stream: with slots 106 to 108
 * and 110 to 112 appended, `buffered` read 212.017 to 226.017, and a seek to
 * 219 fetched nothing and did not end.
 */
import { describe, expect, it } from 'vitest';
import type { Effect, KernelState, Presentation } from '../../../src/index.js';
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

type Ranges = { start: number; end: number }[];

/**
 * Paused in a scrub with `shown` as the video track: the video buffer holds
 * `video`, audio is buffered throughout, nothing is in flight. The buffer
 * goal is 1 s, so a slot that covers the playhead for a second asks for no
 * slot after it.
 */
function scrubbing(video: Ranges, shown: 't' | 'v' = 't'): KernelState {
  let state = initialState();
  [state] = reduce(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
  [state] = reduce(state, { type: 'LOAD', url: 'https://cdn.example/master.m3u8' });
  [state] = reduce(state, { type: 'MANIFEST_LOADED', presentation: withTrick });
  if (shown === 't') [state] = reduce(state, { type: 'SELECT_TRACK', trackId: 't', apply: 'now' });
  expect(state.tracks.active.get('video')).toBe(shown);
  return {
    ...state,
    lifecycle: { phase: 'ready' },
    scheduling: { ...state.scheduling, inflight: new Map(), bufferGoal: 1 },
    buffers: new Map([
      ['sb:video', { codecs: 'avc1', ranges: video, pendingAppends: 0, initFor: `${shown}-1` }],
      ['sb:audio', { codecs: 'mp4a', ranges: [{ start: 0, end: 40 }], pendingAppends: 0 }],
    ]),
  };
}

function step(state: KernelState, msg: Parameters<typeof reduce>[1]) {
  return reduce(deepFreeze(structuredClone(state)), msg);
}

function fetched(fx: readonly Effect[]): string[] {
  return fx.flatMap((e) => (e.kind === 'fetch' && !e.url.includes('/a1/') ? [e.url] : []));
}

/** The video request in flight loads, and its append ends with the buffer reporting `ranges`. */
function land(state: KernelState, ranges: Ranges): [KernelState, readonly Effect[]] {
  const request = [...state.scheduling.inflight.values()].find((r) => r.sbId === 'sb:video');
  if (request === undefined) throw new Error('no video request in flight');
  const [loaded] = step(state, {
    type: 'SEGMENT_LOADED',
    trackId: request.trackId,
    seq: request.seq,
    token: request.token,
    bytes: new ArrayBuffer(8),
    rtt: 0,
    size: 8,
  });
  const [next, fx] = step(loaded, { type: 'SOURCEBUFFER_UPDATEEND', sbId: 'sb:video', ranges });
  return [next, fx];
}

const held = (state: KernelState) => state.buffers.get('sb:video')?.ranges;

describe('the ranges of a buffer while an I-frame track shows', () => {
  it('a slot the browser reports and no append filled stays a gap, and a seek into it fetches it', () => {
    // Slots 4 and 5 are buffered. The scrub goes to slot 2 and skips slot 3.
    const [sought, soughtFx] = step(scrubbing([{ start: 8.017, end: 12.017 }]), {
      type: 'SEEKING',
      to: 4.5,
    });
    expect(fetched(soughtFx)).toEqual(['https://cdn.example/t1/2.m4s']);
    // One frame length lies between the two ranges, and the browser
    // reports them as one.
    const [landed, landedFx] = land(sought, [{ start: 4.017, end: 12.017 }]);
    expect(held(landed)).toEqual([
      { start: 4.017, end: 6 },
      { start: 8.017, end: 12.017 },
    ]);
    expect(fetched(landedFx)).toEqual([]);

    const [, holeFx] = step(landed, { type: 'SEEKING', to: 7 });
    expect(fetched(holeFx)).toEqual(['https://cdn.example/t1/3.m4s']);
  });

  it('a later report from the buffer does not close the gap', () => {
    const [sought] = step(scrubbing([{ start: 8.017, end: 12.017 }]), { type: 'SEEKING', to: 4.5 });
    const [landed] = land(sought, [{ start: 4.017, end: 12.017 }]);
    // An eviction behind the playhead ends, and the buffer reports again.
    const [evicted] = step(landed, {
      type: 'SOURCEBUFFER_UPDATEEND',
      sbId: 'sb:video',
      ranges: [{ start: 4.017, end: 12.017 }],
    });
    expect(held(evicted)).toEqual([
      { start: 4.017, end: 6 },
      { start: 8.017, end: 12.017 },
    ]);
  });

  it('the slot that fills the gap closes it', () => {
    const [sought] = step(scrubbing([{ start: 8.017, end: 12.017 }]), { type: 'SEEKING', to: 4.5 });
    const [landed] = land(sought, [{ start: 4.017, end: 12.017 }]);
    const [hole] = step(landed, { type: 'SEEKING', to: 7 });
    const [filled] = land(hole, [{ start: 4.017, end: 12.017 }]);
    expect(held(filled)).toEqual([{ start: 4.017, end: 12.017 }]);
  });

  it('slots appended one after the other read as one range', () => {
    // The media of a slot starts 0.017 s after it: no gap worth keeping.
    const [sought] = step(scrubbing([{ start: 8.017, end: 12.017 }]), { type: 'SEEKING', to: 6.5 });
    const [landed] = land(sought, [{ start: 6.017, end: 12.017 }]);
    expect(held(landed)).toEqual([{ start: 6.017, end: 12.017 }]);
  });

  it('media that lands outside the slot of its segment, past what was known, stays', () => {
    // A playlist places a segment only as well as its timeline was aligned.
    const [sought] = step(scrubbing([{ start: 8.017, end: 12.017 }]), { type: 'SEEKING', to: 2.5 });
    const reported = [
      { start: 1.4, end: 3.4 },
      { start: 8.017, end: 12.017 },
    ];
    const [landed] = land(sought, reported);
    expect(held(landed)).toEqual(reported);
  });

  it('the normal track keeps the ranges as the buffer reports them', () => {
    const [sought, soughtFx] = step(scrubbing([{ start: 8, end: 12 }], 'v'), {
      type: 'SEEKING',
      to: 0.5,
    });
    expect(fetched(soughtFx)).toEqual(['https://cdn.example/v1/0.m4s']);
    const [landed] = land(sought, [{ start: 0, end: 12 }]);
    expect(held(landed)).toEqual([{ start: 0, end: 12 }]);
  });
});
