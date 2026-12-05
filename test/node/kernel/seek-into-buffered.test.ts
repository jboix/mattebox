import { describe, expect, it } from 'vitest';
import type { Effect, KernelState, TimeRangesSnapshot } from '../../../src/index.js';
import { createReducer, initialState } from '../../../src/kernel/reducer.js';
import { deepFreeze, vodFixture } from './helpers.js';

const reduce = createReducer();

/**
 * A ready engine whose element seeks to `time`, with the ranges each buffer
 * held before the append under test. Nothing is in flight.
 */
function seekingAt(
  time: number,
  video: TimeRangesSnapshot,
  audio: TimeRangesSnapshot,
  seeking = true,
): KernelState {
  let state = initialState();
  [state] = reduce(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
  [state] = reduce(state, { type: 'LOAD', url: 'https://cdn.example/master.m3u8' });
  [state] = reduce(state, { type: 'MANIFEST_LOADED', presentation: vodFixture });
  return deepFreeze(
    structuredClone({
      ...state,
      scheduling: { ...state.scheduling, inflight: new Map() },
      buffers: new Map([
        ['sb:video', { codecs: 'avc1', ranges: video, pendingAppends: 1 }],
        ['sb:audio', { codecs: 'mp4a', ranges: audio, pendingAppends: 0 }],
      ]),
      playback: { currentTime: time, buffered: [], seeking },
    }),
  );
}

function seeks(effects: readonly Effect[]): number[] {
  return effects.flatMap((effect) => (effect.kind === 'seekElement' ? [effect.to] : []));
}

/** The video append that ends, leaving the buffer with `ranges`. */
function videoAppended(state: KernelState, ranges: TimeRangesSnapshot) {
  return reduce(state, { type: 'SOURCEBUFFER_UPDATEEND', sbId: 'sb:video', ranges });
}

describe('a seek that waits just before the buffered media', () => {
  it('moves into the media once every buffer has some', () => {
    // The live start: the seek lands 50 ms before the edge, and the first
    // segment of each track starts at the edge.
    const state = seekingAt(3.95, [], [{ start: 4, end: 8 }]);
    const [next, effects] = videoAppended(state, [{ start: 4, end: 8 }]);
    expect(seeks(effects)).toEqual([4.05]);
    expect(next.playback.currentTime).toBe(4.05);
    expect(next.playback.seeking).toBe(true);
  });

  it('lands where the buffer that starts last has media', () => {
    const state = seekingAt(3.95, [], [{ start: 4.005, end: 8 }]);
    const [, effects] = videoAppended(state, [{ start: 4, end: 8 }]);
    expect(seeks(effects)).toEqual([4.005 + 0.05]);
  });

  it('seeks before it fetches, so the next segment follows the new position', () => {
    const state = seekingAt(3.95, [], [{ start: 4, end: 8 }]);
    const [, effects] = videoAppended(state, [{ start: 4, end: 8 }]);
    expect(effects[0]).toEqual({ kind: 'seekElement', to: 4.05 });
  });

  it('moves once: the appends that follow leave the seek alone', () => {
    const state = seekingAt(3.95, [], [{ start: 4, end: 8 }]);
    const [moved] = videoAppended(state, [{ start: 4, end: 8 }]);
    const [, effects] = reduce(moved, {
      type: 'SOURCEBUFFER_UPDATEEND',
      sbId: 'sb:audio',
      ranges: [{ start: 4, end: 12 }],
    });
    expect(seeks(effects)).toEqual([]);
  });

  it('waits while a buffer has nothing there yet', () => {
    const state = seekingAt(3.95, [], []);
    const [next, effects] = videoAppended(state, [{ start: 4, end: 8 }]);
    expect(seeks(effects)).toEqual([]);
    expect(next.playback.currentTime).toBe(3.95);
  });

  it('waits while one buffer ends where the other starts', () => {
    // Video walked back to the segment before, audio did not: the two
    // overlap only once the next video segment lands.
    const state = seekingAt(3.95, [], [{ start: 4, end: 8 }]);
    const [, effects] = videoAppended(state, [{ start: 0, end: 4 }]);
    expect(seeks(effects)).toEqual([]);
  });

  it('leaves a seek whose target the buffers hold', () => {
    const state = seekingAt(4.2, [], [{ start: 4, end: 8 }]);
    const [, effects] = videoAppended(state, [{ start: 4, end: 8 }]);
    expect(seeks(effects)).toEqual([]);
  });

  it('leaves a hole wider than the gap the scheduler tolerates', () => {
    // The scheduler fetches the segment under the playhead for this one.
    const state = seekingAt(3.5, [], [{ start: 4, end: 8 }]);
    const [, effects] = videoAppended(state, [{ start: 4, end: 8 }]);
    expect(seeks(effects)).toEqual([]);
  });

  it('leaves an element that is not seeking', () => {
    const state = seekingAt(3.95, [], [{ start: 4, end: 8 }], false);
    const [, effects] = videoAppended(state, [{ start: 4, end: 8 }]);
    expect(seeks(effects)).toEqual([]);
  });
});

describe('a seek that lands just before media the buffers already hold', () => {
  /** The element reports a seek to `time`. No append is pending and nothing is in flight. */
  function seekTo(time: number, video: TimeRangesSnapshot, audio: TimeRangesSnapshot) {
    const state = seekingAt(0, video, audio, false);
    const buffers = new Map(state.buffers);
    buffers.set('sb:video', { codecs: 'avc1', ranges: video, pendingAppends: 0 });
    return reduce(deepFreeze(structuredClone({ ...state, buffers })), {
      type: 'SEEKING',
      to: time,
    });
  }

  it('moves into the media at once: no append is on its way to move it later', () => {
    const [next, effects] = seekTo(3.8, [{ start: 4, end: 8 }], [{ start: 4.005, end: 8 }]);
    expect(effects[0]).toEqual({ kind: 'seekElement', to: 4.005 + 0.05 });
    expect(next.playback.currentTime).toBe(4.005 + 0.05);
    expect(next.playback.seeking).toBe(true);
  });

  it('leaves the seek it made where it is', () => {
    const [moved] = seekTo(3.8, [{ start: 4, end: 8 }], [{ start: 4, end: 8 }]);
    const [, effects] = reduce(moved, { type: 'SEEKING', to: 4.05 });
    expect(seeks(effects)).toEqual([]);
  });

  it('leaves a seek whose target the buffers hold', () => {
    const [next, effects] = seekTo(4.2, [{ start: 4, end: 8 }], [{ start: 4, end: 8 }]);
    expect(seeks(effects)).toEqual([]);
    expect(next.playback.currentTime).toBe(4.2);
  });

  it('leaves a seek to a place a buffer has nothing near', () => {
    const [, effects] = seekTo(3.8, [], [{ start: 4, end: 8 }]);
    expect(seeks(effects)).toEqual([]);
  });

  it('loads the segment under the target when a buffer starts later than the gap the scheduler tolerates', () => {
    // A seek to 3.757 with video buffered from 4.033 and audio from 3.785:
    // the video is 0.276 s ahead. The same offsets as a seek to 191.757 on
    // Apple's fMP4 example stream, where nothing loaded and the seek never ended.
    const [next, effects] = seekTo(3.757, [{ start: 4.033, end: 8 }], [{ start: 3.785, end: 8 }]);
    expect(seeks(effects)).toEqual([]);
    expect(next.playback.currentTime).toBe(3.757);
    expect(effects.flatMap((e) => (e.kind === 'fetch' ? [e.url] : []))).toEqual([
      'https://cdn.example/v1/0.m4s',
    ]);
  });
});
