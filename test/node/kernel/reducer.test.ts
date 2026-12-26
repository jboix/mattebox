import { describe, expect, it } from 'vitest';
import type { Effect, InflightRequest, KernelState, SliceReducer } from '../../../src/index.js';
import { createReducer, initialState, isCommand } from '../../../src/kernel/reducer.js';
import { deepFreeze, readyStateWithInflight, vodFixture } from './helpers.js';

const reduce = createReducer();

function frozen(state: KernelState): KernelState {
  return deepFreeze(structuredClone(state));
}

function emptyBuffer(): ArrayBuffer {
  return new ArrayBuffer(8);
}

/**
 * An 8 s ad over the VOD fixture's tracks, its video rendition under another
 * id, as a pre-roll's playlist would be.
 */
function adFixture(): typeof vodFixture {
  const [video, audio] = vodFixture.periods[0]?.tracks ?? [];
  if (video === undefined || audio === undefined) throw new Error('fixture');
  return {
    ...vodFixture,
    id: 'ad',
    duration: 8,
    periods: [
      {
        id: 'p0',
        start: 0,
        tracks: [
          {
            ...video,
            renditions: video.renditions.map((r) => ({
              ...r,
              id: 'ad-v',
              segments: [{ seq: 0, start: 0, duration: 4, url: 'https://ads.example/v/0.m4s' }],
            })),
          },
          audio,
        ],
      },
    ],
  };
}

describe('lifecycle', () => {
  it('walks idle to ready through attach, load, and manifest', () => {
    let state = frozen(initialState());
    let fx: readonly Effect[];

    [state, fx] = reduce(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
    expect(state.lifecycle.phase).toBe('attaching');
    expect(fx).toEqual([]);

    [state, fx] = reduce(frozen(state), { type: 'LOAD', url: 'https://cdn.example/master.m3u8' });
    expect(state.lifecycle.phase).toBe('loading');
    expect(fx).toEqual([
      {
        kind: 'fetch',
        token: 't1:manifest',
        url: 'https://cdn.example/master.m3u8',
        timeout: 10_000,
      },
    ]);

    [state, fx] = reduce(frozen(state), { type: 'MANIFEST_LOADED', presentation: vodFixture });
    expect(state.lifecycle.phase).toBe('ready');
    expect(state.tracks.available).toEqual(['v', 'a']);
    // The manifest kicks the buffer-goal loop: one fetch per media track.
    expect(state.scheduling.inflight.size).toBe(2);
    expect(fx.map((e) => e.kind)).toContain('setDuration');
  });

  it('rejects ATTACH when already attached, without throwing', () => {
    const attached: KernelState = { ...initialState(), lifecycle: { phase: 'ready' } };
    const [state, fx] = reduce(frozen(attached), {
      type: 'ATTACH',
      element: {} as HTMLMediaElement,
    });
    expect(state.lifecycle.phase).toBe('ready');
    expect(fx).toEqual([
      {
        kind: 'emit',
        event: 'command:rejected',
        payload: { command: 'ATTACH', reason: 'already attached' },
      },
    ]);
  });

  it('rejects LOAD before attach and after a source is loaded', () => {
    const [, idleFx] = reduce(frozen(initialState()), { type: 'LOAD', url: 'u' });
    expect(idleFx[0]).toMatchObject({ kind: 'emit', event: 'command:rejected' });

    const [, loadedFx] = reduce(frozen(readyStateWithInflight([])), { type: 'LOAD', url: 'u' });
    expect(loadedFx[0]).toMatchObject({ kind: 'emit', event: 'command:rejected' });
  });

  it('DETACH aborts in-flight requests and resets to idle, idempotently', () => {
    const state = readyStateWithInflight([
      { token: 't1', trackId: 'v', seq: 0, url: 'u', sbId: 'sb-v' },
    ]);
    const [next, fx] = reduce(frozen(state), { type: 'DETACH' });
    expect(next.lifecycle.phase).toBe('idle');
    expect(fx).toEqual([{ kind: 'abort', token: 't1' }]);

    const [again, fxAgain] = reduce(frozen(next), { type: 'DETACH' });
    expect(again.lifecycle.phase).toBe('idle');
    expect(fxAgain).toEqual([]);
  });

  it('UNLOAD returns to the attached phase and keeps the token counter', () => {
    const state = readyStateWithInflight([{ token: 't1', trackId: 'v', seq: 0, url: 'u' }]);
    const [next, fx] = reduce(frozen(state), { type: 'UNLOAD' });
    expect(next.lifecycle.phase).toBe('attaching');
    expect(next.presentation).toBeNull();
    expect(next.scheduling.tokenSeq).toBe(state.scheduling.tokenSeq);
    // The MediaSource goes with the source, so the next load starts fresh.
    expect(fx).toEqual([{ kind: 'abort', token: 't1' }, { kind: 'resetSource' }]);
  });

  it('UNLOAD while idle resets nothing on the element', () => {
    const [next, fx] = reduce(frozen(initialState()), { type: 'UNLOAD' });
    expect(next.lifecycle.phase).toBe('idle');
    expect(fx).toEqual([]);
  });

  it('the next source picks its own video rendition, not the one chosen before the UNLOAD', () => {
    // The interstitials stage does this: the content decides once, a pre-roll
    // replaces it, and the ad's video renditions have other ids. The reset
    // state starts the quality version again, so a choice remembered across
    // the UNLOAD names a rendition the ad does not have, and its video never
    // fetches a segment.
    const own = createReducer();
    const ad = adFixture();
    let state = frozen(initialState());
    [state] = own(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
    [state] = own(frozen(state), { type: 'LOAD', url: 'https://cdn.example/master.m3u8' });
    [state] = own(frozen(state), { type: 'MANIFEST_LOADED', presentation: vodFixture });
    expect(state.quality.active).toBe('v-1');
    [state] = own(frozen(state), { type: 'UNLOAD' });
    [state] = own(frozen(state), { type: 'LOAD', url: 'https://ads.example/ad.m3u8' });
    const [loaded, fx] = own(frozen(state), { type: 'MANIFEST_LOADED', presentation: ad });
    expect(loaded.quality.active).toBe('ad-v');
    expect(fx).toContainEqual(
      expect.objectContaining({ kind: 'fetch', url: 'https://ads.example/v/0.m4s' }),
    );
  });

  it('a second reducer over the same hooks keeps its own rendition choice', () => {
    // A preload's dry run builds its reducer over the engine's hooks. While a
    // pre-roll plays, the dry run decides for the content at the quality
    // version the ad is at, and the ad must not take the content's rendition.
    const hooks = {};
    const live = createReducer(undefined, undefined, hooks);
    const dry = createReducer(undefined, undefined, hooks);
    const ready = (reduce: typeof live, presentation: typeof vodFixture): KernelState => {
      let state = frozen(initialState());
      [state] = reduce(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
      [state] = reduce(frozen(state), { type: 'LOAD', url: `https://${presentation.id}/m.m3u8` });
      [state] = reduce(frozen(state), { type: 'MANIFEST_LOADED', presentation });
      return state;
    };
    expect(ready(dry, vodFixture).quality.active).toBe('v-1');
    expect(ready(live, adFixture()).quality.active).toBe('ad-v');
  });
});

describe('a seek the element reports, with a fetch in flight', () => {
  const media = (seq: number): InflightRequest => ({
    token: `t${seq}`,
    trackId: 'v',
    seq,
    url: `https://cdn.example/v/${seq}.m4s`,
    sbId: 'sb-v',
    renditionId: 'v-1',
    segmentStart: seq * 4,
    segmentDuration: 4,
  });
  const aborted = (fx: readonly Effect[]): readonly Effect[] =>
    fx.filter((effect) => effect.kind === 'abort');

  it('aborts the request for the place the playhead left', () => {
    // The page wrote `currentTime`: no SEEK command came first.
    const [state, fx] = reduce(frozen(readyStateWithInflight([media(0)])), {
      type: 'SEEKING',
      to: 100,
    });
    expect(aborted(fx)).toEqual([{ kind: 'abort', token: 't0' }]);
    expect(state.scheduling.inflight.has('t0')).toBe(false);
  });

  it('keeps the request whose segment holds the new position', () => {
    const [state, fx] = reduce(frozen(readyStateWithInflight([media(25)])), {
      type: 'SEEKING',
      to: 101,
    });
    expect(aborted(fx)).toEqual([]);
    expect(state.scheduling.inflight.has('t25')).toBe(true);
  });

  it('keeps the request at the end of what is buffered from the new position', () => {
    const state = readyStateWithInflight([media(27)]);
    const buffered: KernelState = {
      ...state,
      buffers: new Map([
        ['sb-v', { codecs: 'avc1.64001f', ranges: [{ start: 100, end: 108 }], pendingAppends: 0 }],
      ]),
    };
    const [, fx] = reduce(frozen(buffered), { type: 'SEEKING', to: 102 });
    expect(aborted(fx)).toEqual([]);
  });

  it('keeps an init segment, which its rendition needs at any position', () => {
    const init: InflightRequest = { token: 't1', trackId: 'v', seq: -1, url: 'u', sbId: 'sb-v' };
    const [, fx] = reduce(frozen(readyStateWithInflight([init])), { type: 'SEEKING', to: 100 });
    expect(aborted(fx)).toEqual([]);
  });
});

describe('seek during in-flight fetch', () => {
  it('aborts the fetch, and the late segment produces no append', () => {
    let state = readyStateWithInflight([
      { token: 't1', trackId: 'v', seq: 0, url: 'u', sbId: 'sb-v' },
    ]);
    let fx: readonly Effect[];

    [state, fx] = reduce(frozen(state), { type: 'SEEK', to: 100 });
    expect(fx).toContainEqual({ kind: 'abort', token: 't1' });
    expect(fx).toContainEqual({ kind: 'seekElement', to: 100 });
    expect(state.scheduling.inflight.size).toBe(0);

    // The fact arrives anyway. It must be absorbed, not rejected.
    [state, fx] = reduce(frozen(state), {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: 0,
      bytes: emptyBuffer(),
      rtt: 30,
      size: 900,
    });
    expect(fx.filter((e) => e.kind === 'append')).toHaveLength(0);
  });

  it('a late segment for an aborted request never matches the refetch that replaced it', () => {
    // After a quality switch the aborted request and its replacement share
    // track and sequence; only the token tells them apart. The stale bytes
    // belong to another rendition and would decode against the wrong init.
    const state = readyStateWithInflight([
      { token: 't2', trackId: 'v', seq: 0, url: 'u-high', sbId: 'sb-v', renditionId: 'high' },
    ]);
    const [same, staleFx] = reduce(frozen(state), {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: 0,
      token: 't1',
      bytes: emptyBuffer(),
      rtt: 30,
      size: 900,
    });
    expect(staleFx.filter((e) => e.kind === 'append')).toHaveLength(0);
    expect(same.scheduling.inflight.has('t2')).toBe(true);

    const [, freshFx] = reduce(frozen(same), {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: 0,
      token: 't2',
      bytes: emptyBuffer(),
      rtt: 30,
      size: 900,
    });
    expect(freshFx.filter((e) => e.kind === 'append')).toHaveLength(1);
  });

  it('a media segment whose rendition is not the one the buffer is initialized for is dropped', () => {
    // A constraint moved the buffer to 'low' (its init landed) while a
    // 'high' segment was still in flight. Appending it would hand the
    // decoder high frames under low parameter sets.
    const base = readyStateWithInflight([
      { token: 't2', trackId: 'v', seq: 3, url: 'u-high', sbId: 'sb-v', renditionId: 'high' },
    ]);
    const state: KernelState = {
      ...base,
      buffers: new Map([
        ['sb-v', { codecs: 'video/mp4', ranges: [], pendingAppends: 0, initFor: 'low' }],
      ]),
    };
    const [next, fx] = reduce(frozen(state), {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: 3,
      token: 't2',
      bytes: emptyBuffer(),
      rtt: 30,
      size: 900,
    });
    expect(fx.filter((e) => e.kind === 'append')).toHaveLength(0);
    expect(fx).toContainEqual(
      expect.objectContaining({ kind: 'emit', event: 'quality:stale-segment' }),
    );
    expect(next.scheduling.inflight.has('t2')).toBe(false);
  });

  describe('an init segment on a buffer codec-probe typed', () => {
    type Loaded = NonNullable<KernelState['presentation']>;
    const probed = 'video/mp4; codecs="avc1.64001f"';

    /** The fixture with the video rendition's codecs replaced, and its init in flight. */
    function initState(codecs: string | null): KernelState {
      const period = vodFixture.periods[0] as Loaded['periods'][number];
      const video = period.tracks[0] as Loaded['periods'][number]['tracks'][number];
      const presentation: Loaded = {
        ...vodFixture,
        periods: [
          {
            ...period,
            tracks: [{ ...video, renditions: video.renditions.map((r) => ({ ...r, codecs })) }],
          },
        ],
      };
      const base = readyStateWithInflight([
        { token: 't2', trackId: 'v', seq: -1, url: 'u-init', sbId: 'sb-v', renditionId: 'v-1' },
      ]);
      return {
        ...base,
        presentation,
        buffers: new Map([['sb-v', { codecs: probed, ranges: [], pendingAppends: 0 }]]),
      };
    }

    const initLoaded = {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: -1,
      token: 't2',
      bytes: emptyBuffer(),
      rtt: 30,
      size: 800,
    } as const;

    it('keeps the probed type when the rendition declares no codecs', () => {
      // A bare media playlist. A changeType back to plain video/mp4 fails in
      // Chrome and WebKit, which is why the buffer was probed at all.
      const [next, fx] = reduce(frozen(initState(null)), initLoaded);
      expect(fx.filter((e) => e.kind === 'changeType')).toHaveLength(0);
      expect(fx.filter((e) => e.kind === 'append')).toHaveLength(1);
      expect(next.buffers.get('sb-v')).toMatchObject({ codecs: probed, initFor: 'v-1' });
    });

    it('still changes type when the rendition declares another codec family', () => {
      const [next, fx] = reduce(frozen(initState('hvc1.1.6.L93')), initLoaded);
      const hevc = 'video/mp4; codecs="hvc1.1.6.L93"';
      expect(fx).toContainEqual({ kind: 'changeType', sbId: 'sb-v', codecs: hevc });
      expect(next.buffers.get('sb-v')?.codecs).toBe(hevc);
    });
  });

  it('rejects SEEK with nothing loaded', () => {
    const [, fx] = reduce(frozen(initialState()), { type: 'SEEK', to: 10 });
    expect(fx[0]).toMatchObject({ kind: 'emit', event: 'command:rejected' });
  });
});

describe('segment completion', () => {
  it('appends a matched segment and tracks the pending append', () => {
    const state = readyStateWithInflight([
      { token: 't1', trackId: 'v', seq: 0, url: 'u', sbId: 'sb-v' },
    ]);
    const bytes = emptyBuffer();
    const [next, fx] = reduce(frozen(state), {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: 0,
      bytes,
      rtt: 100,
      size: 100_000,
    });
    expect(fx[0]).toMatchObject({ kind: 'append', sbId: 'sb-v', data: bytes });
    expect(next.buffers.get('sb-v')?.pendingAppends).toBe(1);
    // Completion drives the loop; the next fetch may already be in flight.
    expect(next.stats.throughputEwma).toBe(8_000_000);
  });

  it("a segment of a track other than the active rendition's does not sample throughput", () => {
    // An audio segment arrives while video is active: its size says
    // nothing about the video bitrate the chooser is deciding on.
    const base = readyStateWithInflight([
      { token: 'ta', trackId: 'a', seq: 0, url: 'ua', sbId: 'sb-v' },
    ]);
    const state: KernelState = { ...base, quality: { ...base.quality, active: 'v-1' } };
    const before = state.stats.throughputEwma;
    const [next] = reduce(frozen(state), {
      type: 'SEGMENT_LOADED',
      trackId: 'a',
      seq: 0,
      token: 'ta',
      bytes: emptyBuffer(),
      rtt: 100,
      size: 100_000,
    });
    expect(next.stats.throughputEwma).toBe(before);
  });

  it('a manifest with the same track list does not re-emit tracks:changed', () => {
    let state = frozen(initialState());
    [state] = reduce(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
    [state] = reduce(frozen(state), { type: 'LOAD', url: 'https://cdn.example/master.m3u8' });
    let fx: readonly Effect[];
    [state, fx] = reduce(frozen(state), { type: 'MANIFEST_LOADED', presentation: vodFixture });
    const changed = (effects: readonly Effect[]) =>
      effects.filter((e) => e.kind === 'emit' && e.event === 'tracks:changed');
    expect(changed(fx)).toHaveLength(1);
    [, fx] = reduce(frozen(state), { type: 'MANIFEST_LOADED', presentation: vodFixture });
    expect(changed(fx)).toHaveLength(0);
  });

  it('three consecutive buffer failures trip the breaker: fatal, aborted, halted', () => {
    let state = readyStateWithInflight([
      { token: 't1', trackId: 'v', seq: 0, url: 'u', sbId: 'sb-v' },
    ]);
    const error = {
      category: 'media',
      code: 'MEDIA_APPEND_FAILED',
      fatal: false,
      recoverable: false,
    } as const;
    let fx: readonly Effect[] = [];
    [state] = reduce(frozen(state), { type: 'SOURCEBUFFER_ERROR', sbId: 'sb-v', error });
    [state] = reduce(frozen(state), { type: 'SOURCEBUFFER_ERROR', sbId: 'sb-v', error });
    expect(state.lifecycle.phase).toBe('ready');
    [state, fx] = reduce(frozen(state), { type: 'SOURCEBUFFER_ERROR', sbId: 'sb-v', error });
    expect(state.lifecycle.phase).toBe('error');
    expect(fx).toContainEqual({ kind: 'abort', token: 't1' });
    expect(state.scheduling.inflight.size).toBe(0);
    // Halted: a driving fact fetches nothing further.
    const [, more] = reduce(frozen(state), {
      type: 'TIME_UPDATE',
      currentTime: 0,
      buffered: [],
    });
    expect(more.filter((e) => e.kind === 'fetch')).toEqual([]);
  });

  it('a successful append resets the breaker', () => {
    let state = readyStateWithInflight([]);
    const error = {
      category: 'media',
      code: 'MEDIA_APPEND_FAILED',
      fatal: false,
      recoverable: false,
    } as const;
    [state] = reduce(frozen(state), { type: 'SOURCEBUFFER_ERROR', sbId: 'sb-v', error });
    [state] = reduce(frozen(state), { type: 'SOURCEBUFFER_ERROR', sbId: 'sb-v', error });
    [state] = reduce(frozen(state), { type: 'SOURCEBUFFER_UPDATEEND', sbId: 'sb-v' });
    expect(state.bufferErrors.has('sb-v')).toBe(false);
    // Two more failures alone stay non-fatal.
    [state] = reduce(frozen(state), { type: 'SOURCEBUFFER_ERROR', sbId: 'sb-v', error });
    [state] = reduce(frozen(state), { type: 'SOURCEBUFFER_ERROR', sbId: 'sb-v', error });
    expect(state.lifecycle.phase).toBe('ready');
  });

  it('a tiny transfer never enters the throughput averages', () => {
    const state = readyStateWithInflight([
      { token: 't1', trackId: 'v', seq: 0, url: 'u', sbId: 'sb-v' },
    ]);
    const [next] = reduce(frozen(state), {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: 0,
      bytes: emptyBuffer(),
      rtt: 100,
      size: 800,
    });
    expect(next.stats.throughputEwma).toBe(0);
    expect(next.stats.throughputFastEwma).toBe(0);
  });

  it('SEGMENT_FAILED clears the request and emits an error event', () => {
    const state = readyStateWithInflight([{ token: 't1', trackId: 'v', seq: 0, url: 'u' }]);
    const [next, fx] = reduce(frozen(state), {
      type: 'SEGMENT_FAILED',
      trackId: 'v',
      seq: 0,
      status: 500,
      error: {
        category: 'network',
        code: 'NETWORK_HTTP_STATUS',
        fatal: false,
        recoverable: true,
      },
    });
    // The failed request is cleared; the error is emitted; and because a
    // failure re-drives scheduling, a replacement fetch for the same track
    // is already in flight (the loop recovers instead of halting silently).
    expect(fx[0]).toMatchObject({ kind: 'emit', event: 'error' });
    const refetch = [...next.scheduling.inflight.values()].find((r) => r.trackId === 'v');
    expect(refetch?.token).not.toBe('t1');
  });
});

describe('facts in the wrong phase are absorbed, never rejected', () => {
  it('absorbs a SOURCEBUFFER_UPDATEEND in idle with no effects', () => {
    const [state, fx] = reduce(frozen(initialState()), {
      type: 'SOURCEBUFFER_UPDATEEND',
      sbId: 'sb-v',
    });
    expect(state).toEqual(initialState());
    expect(fx).toEqual([]);
  });

  it('absorbs an updateend for a buffer removed by a concurrent detach', () => {
    const state = readyStateWithInflight([]);
    const [, fx] = reduce(frozen(state), { type: 'SOURCEBUFFER_UPDATEEND', sbId: 'gone' });
    // The updateend still drives the loop; the point is no error surfaced.
    expect(fx.filter((e) => e.kind === 'emit')).toEqual([]);
  });
});

describe('quota pressure', () => {
  it('emits a remove behind the playhead before any further append', () => {
    const base = readyStateWithInflight([]);
    const state: KernelState = { ...base, playback: { ...base.playback, currentTime: 50 } };
    const [, fx] = reduce(frozen(state), { type: 'QUOTA_EXCEEDED', sbId: 'sb-v' });
    expect(fx).toEqual([{ kind: 'remove', sbId: 'sb-v', start: 0, end: 20 }]);
  });

  it('reports quota exhaustion when nothing is behind the playhead', () => {
    const [, fx] = reduce(frozen(readyStateWithInflight([])), {
      type: 'QUOTA_EXCEEDED',
      sbId: 'sb-v',
    });
    expect(fx).toEqual([{ kind: 'emit', event: 'quota:exhausted', payload: { sbId: 'sb-v' } }]);
  });
});

describe('SELECT_TRACK flushes the previous media track like a pin', () => {
  function audioTrack(id: string, lang: string) {
    return {
      id,
      contentType: 'audio' as const,
      mimeType: 'audio/mp4',
      lang,
      protection: null,
      renditions: [
        {
          id: `${id}-r`,
          bitrate: 128_000,
          codecs: 'mp4a.40.2',
          mimeType: 'audio/mp4',
          segments: [0, 1, 2, 3].map((seq) => ({
            seq,
            start: seq * 4,
            duration: 4,
            url: `https://cdn.example/${id}/${seq}.m4s`,
          })),
        },
      ],
    };
  }
  function twoAudioTracks(): KernelState {
    const base = readyStateWithInflight([]);
    const period = base.presentation?.periods[0];
    if (period === undefined || base.presentation === null) throw new Error('fixture');
    return {
      ...base,
      presentation: {
        ...base.presentation,
        periods: [{ ...period, tracks: [audioTrack('a-en', 'en'), audioTrack('a-de', 'de')] }],
      },
      tracks: { active: new Map([['audio', 'a-en']]), available: ['a-en', 'a-de'] },
      buffers: new Map([
        [
          'sb:audio',
          {
            codecs: 'mp4a.40.2',
            ranges: [{ start: 0, end: 12 }],
            pendingAppends: 0,
            initFor: 'a-en-r',
          },
        ],
      ]),
      playback: { currentTime: 5.3, buffered: [{ start: 0, end: 12 }], seeking: false },
    };
  }

  it("a viewer's choice flushes from the playhead's segment, without nudging the element", () => {
    const [next, fx] = reduce(frozen(twoAudioTracks()), { type: 'SELECT_TRACK', trackId: 'a-de' });
    expect(fx.filter((e) => e.kind === 'remove' || e.kind === 'seekElement')).toEqual([
      { kind: 'remove', sbId: 'sb:audio', start: 4, end: Infinity },
    ]);
    expect(next.buffers.get('sb:audio')?.initFor).toBeUndefined();
  });

  it("a coupling's 'soon' flushes from a boundary ahead, so audio never runs dry", () => {
    const [, fx] = reduce(frozen(twoAudioTracks()), {
      type: 'SELECT_TRACK',
      trackId: 'a-de',
      apply: 'soon',
    });
    // 5.3 s plus the 1.5 s lead falls in segment 1 (4-8 s): the flush starts at 8.
    expect(fx.filter((e) => e.kind === 'remove')).toEqual([
      { kind: 'remove', sbId: 'sb:audio', start: 8, end: Infinity },
    ]);
  });

  it('a track whose playlist is not loaded yet takes its boundaries from the previous track', () => {
    const state = twoAudioTracks();
    const period = state.presentation?.periods[0];
    if (period === undefined || state.presentation === null) throw new Error('fixture');
    const unloaded: KernelState = {
      ...state,
      presentation: {
        ...state.presentation,
        periods: [
          {
            ...period,
            tracks: period.tracks.map((t) =>
              t.id === 'a-de'
                ? { ...t, renditions: t.renditions.map((r) => ({ ...r, segments: [] })) }
                : t,
            ),
          },
        ],
      },
    };
    const [, fx] = reduce(frozen(unloaded), {
      type: 'SELECT_TRACK',
      trackId: 'a-de',
      apply: 'soon',
    });
    expect(fx.filter((e) => e.kind === 'remove')).toEqual([
      { kind: 'remove', sbId: 'sb:audio', start: 8, end: Infinity },
    ]);
  });

  it("'soon' with a buffer shorter than the lead flushes nothing and continues at the end", () => {
    const state = twoAudioTracks();
    const short: KernelState = {
      ...state,
      buffers: new Map([
        ['sb:audio', { codecs: 'mp4a.40.2', ranges: [{ start: 0, end: 6 }], pendingAppends: 0 }],
      ]),
    };
    const [, fx] = reduce(frozen(short), { type: 'SELECT_TRACK', trackId: 'a-de', apply: 'soon' });
    expect(fx.filter((e) => e.kind === 'remove')).toEqual([]);
  });
});

describe('remaining commands', () => {
  it('SELECT_TRACK activates a known track and rejects an unknown one', () => {
    const state = readyStateWithInflight([]);
    const [next, selectFx] = reduce(frozen(state), { type: 'SELECT_TRACK', trackId: 'a' });
    expect(next.tracks.active.get('audio')).toBe('a');
    expect(selectFx).toContainEqual({
      kind: 'emit',
      event: 'tracks:selected',
      payload: { contentType: 'audio', trackId: 'a' },
    });

    // Re-selecting the active track changes nothing and announces nothing.
    const [, againFx] = reduce(frozen(next), { type: 'SELECT_TRACK', trackId: 'a' });
    expect(againFx.some((e) => e.kind === 'emit' && e.event === 'tracks:selected')).toBe(false);

    const [, fx] = reduce(frozen(state), { type: 'SELECT_TRACK', trackId: 'nope' });
    expect(fx[0]).toMatchObject({ kind: 'emit', event: 'command:rejected' });
  });

  it('PIN_RENDITION validates, RELEASE_PIN clears', () => {
    const state = readyStateWithInflight([]);
    const [pinned] = reduce(frozen(state), {
      type: 'PIN_RENDITION',
      renditionId: 'v-1',
      apply: 'soon',
    });
    expect(pinned.quality.pinned).toBe('v-1');

    const [, rejectFx] = reduce(frozen(state), {
      type: 'PIN_RENDITION',
      renditionId: 'v-9',
      apply: 'next',
    });
    expect(rejectFx[0]).toMatchObject({ kind: 'emit', event: 'command:rejected' });

    const [released] = reduce(frozen(pinned), { type: 'RELEASE_PIN' });
    expect(released.quality.pinned).toBeNull();
  });

  it('announces quality:pinned when the pin changes, and only then', () => {
    const announced = (effects: readonly Effect[]) =>
      effects.flatMap((e) =>
        e.kind === 'emit' && e.event === 'quality:pinned' ? [e.payload] : [],
      );
    const pin = { type: 'PIN_RENDITION', renditionId: 'v-1', apply: 'soon' } as const;
    const state = readyStateWithInflight([]);
    // Without a pin, a release changes nothing.
    expect(announced(reduce(frozen(state), { type: 'RELEASE_PIN' })[1])).toEqual([]);
    const [pinned, pinFx] = reduce(frozen(state), pin);
    expect(announced(pinFx)).toEqual([{ pinned: 'v-1' }]);
    expect(announced(reduce(frozen(pinned), pin)[1])).toEqual([]);
    expect(announced(reduce(frozen(pinned), { type: 'RELEASE_PIN' })[1])).toEqual([
      { pinned: null },
    ]);
    // A refused pin announces the refusal alone. An unload is no choice of the viewer.
    expect(announced(reduce(frozen(state), { ...pin, renditionId: 'v-9' })[1])).toEqual([]);
    expect(announced(reduce(frozen(pinned), { type: 'UNLOAD' })[1])).toEqual([]);
  });

  it('CONSTRAIN and RELEASE_CONSTRAINT maintain the named source map', () => {
    let state = frozen(readyStateWithInflight([]));
    [state] = reduce(state, { type: 'CONSTRAIN', source: 'user', constraint: { maxHeight: 720 } });
    expect(state.quality.constraints.get('user')).toEqual({ maxHeight: 720 });

    const [unchanged] = reduce(frozen(state), { type: 'RELEASE_CONSTRAINT', source: 'ghost' });
    expect(unchanged.quality.constraints.size).toBe(1);

    [state] = reduce(frozen(state), { type: 'RELEASE_CONSTRAINT', source: 'user' });
    expect(state.quality.constraints.size).toBe(0);
  });

  it('SET_BUFFER_GOAL validates its argument', () => {
    const [ok] = reduce(frozen(initialState()), { type: 'SET_BUFFER_GOAL', seconds: 45 });
    expect(ok.scheduling.bufferGoal).toBe(45);

    const [, fx] = reduce(frozen(initialState()), { type: 'SET_BUFFER_GOAL', seconds: -1 });
    expect(fx[0]).toMatchObject({ kind: 'emit', event: 'command:rejected' });
  });

  it('ABORT_INFLIGHT scopes to a track when given one', () => {
    const state = readyStateWithInflight([
      { token: 't1', trackId: 'v', seq: 0, url: 'u' },
      { token: 't2', trackId: 'a', seq: 0, url: 'u' },
    ]);
    const [next, fx] = reduce(frozen(state), { type: 'ABORT_INFLIGHT', trackId: 'v' });
    expect(fx).toEqual([{ kind: 'abort', token: 't1' }]);
    expect([...next.scheduling.inflight.keys()]).toEqual(['t2']);
  });

  it('SEEK_TO_LIVE_EDGE rejects on VOD', () => {
    const [, fx] = reduce(frozen(readyStateWithInflight([])), { type: 'SEEK_TO_LIVE_EDGE' });
    expect(fx[0]).toMatchObject({ kind: 'emit', event: 'command:rejected' });
  });
});

describe('remaining facts', () => {
  it('tracks playhead and buffered from TIME_UPDATE, SEEKING, and SEEKED', () => {
    let state = frozen(initialState());
    [state] = reduce(state, {
      type: 'TIME_UPDATE',
      currentTime: 12,
      buffered: [{ start: 0, end: 20 }],
    });
    expect(state.playback).toEqual({
      currentTime: 12,
      buffered: [{ start: 0, end: 20 }],
      seeking: false,
    });

    [state] = reduce(frozen(state), { type: 'SEEKING', to: 50 });
    expect(state.playback.seeking).toBe(true);
    expect(state.playback.currentTime).toBe(50);

    [state] = reduce(frozen(state), { type: 'SEEKED', at: 50 });
    expect(state.playback.seeking).toBe(false);
  });

  it('creates and settles SourceBuffer bookkeeping', () => {
    let state = frozen(initialState());
    [state] = reduce(state, { type: 'SOURCEBUFFER_CREATED', sbId: 'sb-a', codecs: 'mp4a.40.2' });
    expect(state.buffers.get('sb-a')).toEqual({
      codecs: 'mp4a.40.2',
      ranges: [],
      pendingAppends: 0,
    });

    [state] = reduce(frozen(state), { type: 'SOURCEBUFFER_UPDATEEND', sbId: 'sb-a' });
    expect(state.buffers.get('sb-a')?.pendingAppends).toBe(0);
  });

  it('fatal errors move the phase to error and emit an error event', () => {
    const error = {
      category: 'manifest',
      code: 'MANIFEST_PARSE_FAILED',
      fatal: true,
      recoverable: false,
    } as const;
    const [failed, fx] = reduce(frozen(initialState()), { type: 'MANIFEST_FAILED', error });
    expect(failed.lifecycle.phase).toBe('error');
    expect(fx[0]).toMatchObject({ kind: 'emit', event: 'error' });

    const [sbFailed] = reduce(frozen(readyStateWithInflight([])), {
      type: 'SOURCEBUFFER_ERROR',
      sbId: 'sb-v',
      error: { ...error, category: 'media', code: 'MEDIA_APPEND_FAILED' },
    });
    expect(sbFailed.lifecycle.phase).toBe('error');
  });

  it('THROUGHPUT_SAMPLE seeds and then smooths the EWMA', () => {
    let state = frozen(initialState());
    [state] = reduce(state, { type: 'THROUGHPUT_SAMPLE', bps: 1_000_000, trackId: 'v' });
    expect(state.stats.throughputEwma).toBe(1_000_000);

    [state] = reduce(frozen(state), { type: 'THROUGHPUT_SAMPLE', bps: 2_000_000, trackId: 'v' });
    expect(state.stats.throughputEwma).toBeCloseTo(1_200_000);
  });

  it('absorbs ELEMENT_ATTACHED, MEDIASOURCE, STALLED, ENCRYPTED, and PLAYLIST_REFRESHED', () => {
    const state = frozen(readyStateWithInflight([]));
    expect(reduce(state, { type: 'ELEMENT_ATTACHED', element: {} as HTMLMediaElement })[1]).toEqual(
      [],
    );
    expect(reduce(state, { type: 'MEDIASOURCE_OPEN' })[1]).toEqual([]);
    expect(reduce(state, { type: 'MEDIASOURCE_CLOSED' })[1]).toEqual([]);
    expect(
      reduce(state, {
        type: 'PLAYLIST_REFRESHED',
        trackId: 'v',
        mediaSequence: 3,
        segments: [],
      })[1],
    ).toEqual([]);
    expect(reduce(state, { type: 'STALLED', at: 4 })[1]).toEqual([
      { kind: 'emit', event: 'playback:stalled', payload: { at: 4 } },
    ]);
    // A stall carrying the element's ranges refreshes the buffered view,
    // which otherwise only timeupdate writes.
    const [stalled] = reduce(state, {
      type: 'STALLED',
      at: 0,
      buffered: [{ start: 1.44, end: 32 }],
    });
    expect(stalled.playback).toEqual({
      currentTime: 0,
      buffered: [{ start: 1.44, end: 32 }],
      seeking: false,
    });
    const initData = new ArrayBuffer(4);
    expect(reduce(state, { type: 'ENCRYPTED', initDataType: 'cenc', initData })[1]).toEqual([
      { kind: 'emit', event: 'drm:encrypted', payload: { initDataType: 'cenc', initData } },
    ]);
  });
});

describe('slice composition', () => {
  it('runs slice reducers with their own slice and merges the result', () => {
    const counter: SliceReducer<number> = (slice, msg) => [
      (slice ?? 0) + (msg.type === 'STALLED' ? 1 : 0),
      [],
    ];
    const reducer = createReducer([['stalls', counter as SliceReducer]]);
    let [state] = reducer(frozen(initialState()), { type: 'STALLED', at: 1 });
    [state] = reducer(frozen(state), { type: 'STALLED', at: 2 });
    expect(state.stalls).toBe(2);
  });

  it('contains a throwing slice reducer and keeps kernel state intact', () => {
    const boom: SliceReducer = () => {
      throw new Error('slice exploded');
    };
    const reducer = createReducer([['boom', boom]]);
    const [state, fx] = reducer(frozen(initialState()), { type: 'STALLED', at: 1 });
    expect(state.lifecycle.phase).toBe('idle');
    expect(state.boom).toBeUndefined();
    expect(fx).toContainEqual({
      kind: 'emit',
      event: 'kernel:slice-error',
      payload: { slice: 'boom', message: 'Error: slice exploded' },
    });
  });
});

describe('configuration', () => {
  it('every default is overridable and the defaults hold otherwise', () => {
    expect(initialState().scheduling.bufferGoal).toBe(30);
    expect(initialState({ bufferGoalSeconds: 60 }).scheduling.bufferGoal).toBe(60);

    const tuned = createReducer([], {
      backBufferSeconds: 5,
      manifestTimeoutMs: 3_000,
      ewmaAlpha: 0.5,
    });

    const base = readyStateWithInflight([]);
    const at30: KernelState = { ...base, playback: { ...base.playback, currentTime: 30 } };
    const [, quotaFx] = tuned(frozen(at30), { type: 'QUOTA_EXCEEDED', sbId: 'sb-v' });
    expect(quotaFx).toEqual([{ kind: 'remove', sbId: 'sb-v', start: 0, end: 25 }]);

    const attached: KernelState = { ...initialState(), lifecycle: { phase: 'attaching' } };
    const [, loadFx] = tuned(frozen(attached), { type: 'LOAD', url: 'u' });
    expect(loadFx).toEqual([{ kind: 'fetch', token: 't1:manifest', url: 'u', timeout: 3_000 }]);

    let [state] = tuned(frozen(initialState()), {
      type: 'THROUGHPUT_SAMPLE',
      bps: 1_000_000,
      trackId: 'v',
    });
    [state] = tuned(frozen(state), { type: 'THROUGHPUT_SAMPLE', bps: 2_000_000, trackId: 'v' });
    expect(state.stats.throughputEwma).toBeCloseTo(1_500_000);
  });
});

describe('purity', () => {
  it('same inputs give deep-equal outputs and the input is never mutated', () => {
    const state = deepFreeze(
      structuredClone(readyStateWithInflight([{ token: 't1', trackId: 'v', seq: 0, url: 'u' }])),
    );
    const msg = { type: 'SEEK', to: 42 } as const;
    const [a, fxA] = reduce(state, msg);
    const [b, fxB] = reduce(state, msg);
    expect(a).toEqual(b);
    expect(fxA).toEqual(fxB);
  });

  it('isCommand discriminates the taxonomy', () => {
    expect(isCommand({ type: 'SEEK', to: 1 })).toBe(true);
    expect(isCommand({ type: 'SEEKED', at: 1 })).toBe(false);
  });
});

describe('manifest acceptance', () => {
  const unsupported = {
    kind: 'emit',
    event: 'error',
    payload: {
      category: 'manifest',
      code: 'MANIFEST_UNSUPPORTED',
      fatal: true,
      recoverable: false,
    },
  };

  function attached(): KernelState {
    const [state] = reduce(frozen(initialState()), {
      type: 'ATTACH',
      element: {} as HTMLMediaElement,
    });
    return state;
  }

  function loading(reducer = reduce): KernelState {
    const [state] = reducer(frozen(attached()), { type: 'LOAD', url: 'https://cdn.example/m' });
    return state;
  }

  function manifestBytes(text: string, token = 't1:manifest') {
    return {
      type: 'SEGMENT_LOADED' as const,
      trackId: 'manifest',
      seq: 0,
      token,
      bytes: new TextEncoder().encode(text).buffer as ArrayBuffer,
      rtt: 10,
      size: text.length,
    };
  }

  it('a mimeType outside the composition fails the load before any fetch', () => {
    const typed = createReducer([], undefined, { manifestTypes: new Set(['application/x-foo']) });
    const [state, fx] = typed(frozen(attached()), {
      type: 'LOAD',
      url: 'https://cdn.example/song.mp3',
      mimeType: 'audio/mpeg',
    });
    expect(state.lifecycle.phase).toBe('error');
    expect(state.scheduling.inflight.size).toBe(0);
    expect(fx).toEqual([
      { ...unsupported, payload: { ...unsupported.payload, mimeType: 'audio/mpeg' } },
    ]);
  });

  it('an accepted mimeType fetches, whatever its case and parameters', () => {
    const typed = createReducer([], undefined, { manifestTypes: new Set(['application/x-foo']) });
    const [state, fx] = typed(frozen(attached()), {
      type: 'LOAD',
      url: 'https://cdn.example/m',
      mimeType: 'Application/X-Foo; charset=utf-8',
    });
    expect(state.lifecycle.phase).toBe('loading');
    expect(fx.map((e) => e.kind)).toEqual(['fetch']);
  });

  it('without a manifest type set, a mimeType is passed through and fetched', () => {
    const [state, fx] = reduce(frozen(attached()), {
      type: 'LOAD',
      url: 'https://cdn.example/m',
      mimeType: 'audio/mpeg',
    });
    expect(state.lifecycle.phase).toBe('loading');
    expect(fx.map((e) => e.kind)).toEqual(['fetch']);
  });

  it('manifest bytes no slice acts on are reported as unsupported', () => {
    const [state, fx] = reduce(frozen(loading()), manifestBytes('ID3 '));
    expect(state.lifecycle.phase).toBe('error');
    expect(state.scheduling.inflight.size).toBe(0);
    expect(fx).toEqual([
      { ...unsupported, payload: { ...unsupported.payload, url: 'https://cdn.example/m' } },
    ]);
  });

  it('a slice claims the bytes by acting on them; an event alone is not a claim', () => {
    const feeding: SliceReducer = (slice, msg) =>
      msg.type === 'SEGMENT_LOADED' && msg.trackId === 'manifest'
        ? [
            slice,
            [
              {
                kind: 'schedule',
                token: 'adapter:loopback',
                delayMs: 0,
                // biome-ignore lint/suspicious/noThenProperty: the schedule effect's field
                then: { type: 'MANIFEST_LOADED', presentation: vodFixture },
              },
            ],
          ]
        : [slice, []];
    const claiming = createReducer([['adapter', feeding]]);
    const [claimedState, claimedFx] = claiming(frozen(loading(claiming)), manifestBytes('#EXTM3U'));
    expect(claimedState.lifecycle.phase).toBe('loading');
    expect(claimedFx.map((e) => e.kind)).toEqual(['schedule']);

    const observing: SliceReducer = (slice, msg) =>
      msg.type === 'SEGMENT_LOADED'
        ? [slice, [{ kind: 'emit', event: 'observer:seen', payload: null }]]
        : [slice, []];
    const watching = createReducer([['observer', observing]]);
    const [watchedState, watchedFx] = watching(frozen(loading(watching)), manifestBytes('x'));
    expect(watchedState.lifecycle.phase).toBe('error');
    expect(watchedFx.map((e) => e.kind)).toEqual(['emit', 'emit']);
    expect(watchedFx[1]).toMatchObject(unsupported);
  });

  it('a late manifest response for a request no longer in flight is dropped silently', () => {
    const [state, fx] = reduce(frozen(loading()), manifestBytes('x', 't9:manifest'));
    expect(state.lifecycle.phase).toBe('loading');
    expect(fx).toEqual([]);
  });

  it('a failed manifest fetch is fatal: no retry tick, phase error', () => {
    const [state, fx] = reduce(frozen(loading()), {
      type: 'SEGMENT_FAILED',
      trackId: 'manifest',
      seq: 0,
      status: 404,
      error: { category: 'network', code: 'NETWORK_HTTP_STATUS', fatal: false, recoverable: true },
    });
    expect(state.lifecycle.phase).toBe('error');
    expect(state.scheduling.inflight.size).toBe(0);
    expect(fx).toEqual([
      {
        kind: 'emit',
        event: 'error',
        payload: {
          category: 'network',
          code: 'NETWORK_HTTP_STATUS',
          fatal: true,
          recoverable: false,
          status: 404,
        },
      },
    ]);
  });

  it("the transport's Content-Type refusal surfaces the type it saw", () => {
    const [state, fx] = reduce(frozen(loading()), {
      type: 'SEGMENT_FAILED',
      trackId: 'manifest',
      seq: 0,
      status: 200,
      error: {
        category: 'manifest',
        code: 'MANIFEST_UNSUPPORTED',
        fatal: true,
        recoverable: false,
        context: { url: 'https://cdn.example/m', token: 't1:manifest', contentType: 'audio/mpeg' },
      },
    });
    expect(state.lifecycle.phase).toBe('error');
    expect(fx[0]).toMatchObject({
      kind: 'emit',
      event: 'error',
      payload: { code: 'MANIFEST_UNSUPPORTED', status: 200, contentType: 'audio/mpeg' },
    });
  });
});

describe('suspend and resume', () => {
  it('SUSPEND aborts the fetches in flight and gates scheduling until RESUME', () => {
    const state = readyStateWithInflight([
      { token: 't1', trackId: 'v', seq: 0, url: 'u', sbId: 'sb-v' },
    ]);
    const [suspended, fx] = reduce(frozen(state), { type: 'SUSPEND' });
    expect(suspended.lifecycle.phase).toBe('suspended');
    expect(suspended.scheduling.inflight.size).toBe(0);
    expect(fx).toEqual([
      { kind: 'abort', token: 't1' },
      { kind: 'emit', event: 'lifecycle:suspended', payload: {} },
    ]);
    // The source and its buffers stay: this is a freeze, not an unload.
    expect(suspended.presentation).toEqual(state.presentation);
    expect(suspended.buffers.size).toBe(1);

    // Time moving on the paused element schedules nothing.
    const [moved, moveFx] = reduce(frozen(suspended), {
      type: 'TIME_UPDATE',
      currentTime: 0,
      buffered: [],
    });
    expect(moveFx).toEqual([]);
    expect(moved.scheduling.inflight.size).toBe(0);

    // A seek while suspended keeps the freeze.
    const [sought, seekFx] = reduce(frozen(moved), { type: 'SEEKING', to: 2 });
    expect(sought.lifecycle.phase).toBe('suspended');
    expect(seekFx).toEqual([]);

    const [resumed, resumeFx] = reduce(frozen(sought), { type: 'RESUME' });
    expect(resumed.lifecycle.phase).toBe('ready');
    expect(resumeFx.some((e) => e.kind === 'fetch')).toBe(true);
    expect(resumed.scheduling.inflight.size).toBeGreaterThan(0);
  });

  it('rejects SUSPEND outside ready and RESUME outside suspended', () => {
    const [loading, fx] = reduce(frozen({ ...initialState(), lifecycle: { phase: 'loading' } }), {
      type: 'SUSPEND',
    });
    expect(loading.lifecycle.phase).toBe('loading');
    expect(fx).toEqual([
      {
        kind: 'emit',
        event: 'command:rejected',
        payload: { command: 'SUSPEND', reason: 'not ready' },
      },
    ]);

    const [ready, resumeFx] = reduce(frozen(readyStateWithInflight([])), { type: 'RESUME' });
    expect(ready.lifecycle.phase).toBe('ready');
    expect(resumeFx).toEqual([
      {
        kind: 'emit',
        event: 'command:rejected',
        payload: { command: 'RESUME', reason: 'not suspended' },
      },
    ]);
  });

  it('UNLOAD and DETACH leave the suspended phase the usual way', () => {
    const [suspended] = reduce(frozen(readyStateWithInflight([])), { type: 'SUSPEND' });
    const [unloaded, fx] = reduce(frozen(suspended), { type: 'UNLOAD' });
    expect(unloaded.lifecycle.phase).toBe('attaching');
    expect(fx).toEqual([{ kind: 'resetSource' }]);
    const [detached] = reduce(frozen(suspended), { type: 'DETACH' });
    expect(detached.lifecycle.phase).toBe('idle');
  });

  it('a suspended live presentation forgets its window and rejoins at the edge on resume', () => {
    const live: KernelState = {
      ...readyStateWithInflight([]),
      presentation: { ...vodFixture, isLive: true },
      live: { span: { start: 0, end: 20 }, edge: 16 },
      playback: { currentTime: 16, buffered: [], seeking: false },
    };
    const [suspended] = reduce(frozen(live), { type: 'SUSPEND' });
    expect(suspended.live).toBeNull();

    // Resume alone schedules nothing: the window is unknown until a live
    // slice reloads and reports it.
    const [resumed, resumeFx] = reduce(frozen(suspended), { type: 'RESUME' });
    expect(resumed.lifecycle.phase).toBe('ready');
    expect(resumeFx).toEqual([{ kind: 'emit', event: 'lifecycle:resumed', payload: {} }]);

    // The fresh window counts as a first one: the playhead moves to the
    // edge and scheduling starts there.
    const [rejoined, fx] = reduce(frozen(resumed), {
      type: 'LIVE_WINDOW_CHANGED',
      start: 100,
      end: 120,
      edge: 116,
    });
    // Just inside the edge, so the first segment fetched holds the target.
    expect(rejoined.playback.currentTime).toBeCloseTo(115.95);
    expect(fx).toContainEqual({ kind: 'seekElement', to: rejoined.playback.currentTime });
  });
});

describe('a load with a start position', () => {
  const loaded = (start: number) => {
    let state = frozen(initialState());
    [state] = reduce(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
    [state] = reduce(frozen(state), { type: 'LOAD', url: 'https://cdn.example/m.m3u8', start });
    return state;
  };

  it('holds the playhead there, whatever the element reads before it seeks', () => {
    const state = loaded(42);
    expect(state.playback.currentTime).toBe(42);
    const [after] = reduce(frozen(state), { type: 'TIME_UPDATE', currentTime: 0, buffered: [] });
    expect(after.playback.currentTime).toBe(42);
  });

  it('on demand, seeks the element there with the manifest, within the duration', () => {
    const [ready, fx] = reduce(frozen(loaded(42)), {
      type: 'MANIFEST_LOADED',
      presentation: vodFixture,
    });
    expect(fx).toContainEqual({ kind: 'seekElement', to: 42 });
    expect(ready.playback.start).toBeUndefined();
    const [late, lateFx] = reduce(frozen(loaded(900)), {
      type: 'MANIFEST_LOADED',
      presentation: vodFixture,
    });
    expect(lateFx).toContainEqual({ kind: 'seekElement', to: 600 });
    expect(late.playback.currentTime).toBe(600);
  });

  it('live, starts there when the first window holds it, and at the edge when not', () => {
    const live = (start: number) => {
      const [state] = reduce(frozen(loaded(start)), {
        type: 'MANIFEST_LOADED',
        presentation: { ...vodFixture, isLive: true },
      });
      return reduce(frozen(state), {
        type: 'LIVE_WINDOW_CHANGED',
        start: 100,
        end: 120,
        edge: 116,
      });
    };
    const [inside, insideFx] = live(105);
    expect(inside.playback.currentTime).toBe(105);
    expect(insideFx).toContainEqual({ kind: 'seekElement', to: 105 });
    const [outside] = live(20);
    expect(outside.playback.currentTime).toBeCloseTo(115.95);
    expect(outside.playback.start).toBeUndefined();
  });
});

describe('rejected commands and slices', () => {
  it('a rejected command reaches no slice; accepted commands and facts do', () => {
    const seen: string[] = [];
    const probe: SliceReducer<number> = (slice, msg) => {
      seen.push(msg.type);
      return [(slice ?? 0) + 1, []];
    };
    const reduceWithSlice = createReducer([['probe', probe as SliceReducer]]);
    let state = frozen(initialState());
    let fx: readonly Effect[];

    // LOAD before ATTACH is refused: the slice never hears of it.
    [state, fx] = reduceWithSlice(state, { type: 'LOAD', url: 'https://cdn.example/m.m3u8' });
    expect(fx).toEqual([
      {
        kind: 'emit',
        event: 'command:rejected',
        payload: { command: 'LOAD', reason: 'not attached' },
      },
    ]);
    expect(seen).toEqual([]);
    expect(state.probe).toBeUndefined();

    // An accepted command reaches it.
    [state] = reduceWithSlice(frozen(state), { type: 'ATTACH', element: {} as HTMLMediaElement });
    expect(seen).toEqual(['ATTACH']);
    expect(state.probe).toBe(1);

    // SUSPEND outside ready is refused: still nothing for the slice.
    [state, fx] = reduceWithSlice(frozen(state), { type: 'SUSPEND' });
    expect(fx.map((e) => e.kind)).toEqual(['emit']);
    expect(seen).toEqual(['ATTACH']);

    // A fact is never rejected and always delivered.
    [state] = reduceWithSlice(frozen(state), { type: 'TIME_UPDATE', currentTime: 0, buffered: [] });
    expect(seen).toEqual(['ATTACH', 'TIME_UPDATE']);
    expect(state.probe).toBe(2);
  });
});

describe('an init segment that lands before its SourceBuffer', () => {
  type Loaded = NonNullable<KernelState['presentation']>;
  const INIT_URL = 'https://cdn.example/v1/init.mp4';

  /** vodFixture with an init segment on the video rendition. */
  const withInit: Loaded = (() => {
    const period = vodFixture.periods[0] as Loaded['periods'][number];
    const video = period.tracks[0] as Loaded['periods'][number]['tracks'][number];
    return {
      ...vodFixture,
      periods: [
        {
          ...period,
          tracks: [
            {
              ...video,
              renditions: video.renditions.map((r) => ({ ...r, init: { url: INIT_URL } })),
            },
            ...period.tracks.slice(1),
          ],
        },
      ],
    };
  })();

  /** Loaded to the point where the video init is in flight and no buffer exists yet. */
  function loadedState(): { state: KernelState; token: string; sbId: string } {
    let state = frozen(initialState());
    [state] = reduce(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
    [state] = reduce(frozen(state), { type: 'LOAD', url: 'https://cdn.example/master.m3u8' });
    const [loaded, fx] = reduce(frozen(state), {
      type: 'MANIFEST_LOADED',
      presentation: withInit,
    });
    state = loaded;
    const init = fx.find((e) => e.kind === 'fetch' && e.url === INIT_URL);
    const create = fx.find((e) => e.kind === 'createSourceBuffer');
    if (init?.kind !== 'fetch' || create?.kind !== 'createSourceBuffer') {
      throw new Error('expected an init fetch beside the buffer request');
    }
    return { state, token: init.token, sbId: create.sbId };
  }

  const initLoaded = (token: string) =>
    ({
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: -1,
      token,
      bytes: emptyBuffer(),
      rtt: 20,
      size: 700,
    }) as const;

  it('is held, not fetched again', () => {
    // The controller keeps the append until the buffer opens, so a second
    // fetch of the same bytes would be waste. A slow sourceopen would
    // repeat it until the scheduling breaker called it a loop.
    const { state, token, sbId } = loadedState();
    const [next, fx] = reduce(frozen(state), initLoaded(token));
    expect(fx.filter((e) => e.kind === 'fetch' && e.url === INIT_URL)).toHaveLength(0);
    expect(fx.filter((e) => e.kind === 'append')).toHaveLength(1);
    expect(next.scheduling.pendingInit?.get(sbId)).toBe('v-1');
  });

  it('initializes the buffer on creation, and media follows', () => {
    const { state, token, sbId } = loadedState();
    const [held] = reduce(frozen(state), initLoaded(token));
    const [next, fx] = reduce(frozen(held), {
      type: 'SOURCEBUFFER_CREATED',
      sbId,
      codecs: 'video/mp4; codecs="avc1.64001f"',
    });
    expect(next.buffers.get(sbId)?.initFor).toBe('v-1');
    expect(next.scheduling.pendingInit).toBeUndefined();
    expect(fx.filter((e) => e.kind === 'fetch' && e.url !== INIT_URL)).not.toHaveLength(0);
  });

  it('is fetched again when the buffer fails to open', () => {
    const { state, token, sbId } = loadedState();
    const [held] = reduce(frozen(state), initLoaded(token));
    const [failed] = reduce(frozen(held), {
      type: 'SOURCEBUFFER_ERROR',
      sbId,
      error: {
        category: 'media',
        code: 'MEDIA_SOURCE_CLOSED',
        fatal: false,
        recoverable: true,
      },
    });
    expect(failed.scheduling.pendingInit).toBeUndefined();
    const [, fx] = reduce(frozen(failed), { type: 'TICK', token: 'kernel:retry' });
    expect(fx.filter((e) => e.kind === 'fetch' && e.url === INIT_URL)).toHaveLength(1);
  });
});

describe('buffer errors', () => {
  it('the error event carries what the buffer layer knew', () => {
    const reduce = createReducer();
    const [, effects] = reduce(initialState(), {
      type: 'SOURCEBUFFER_ERROR',
      sbId: 'video',
      error: {
        category: 'media',
        code: 'MEDIA_APPEND_FAILED',
        fatal: true,
        recoverable: false,
        context: {
          declaredType: 'video/mp4; codecs="avc1.4d401f"',
          probedType: 'video/mp4; codecs="avc1.64001f"',
        },
      },
    });
    const event = effects.find((e) => e.kind === 'emit' && e.event === 'error');
    expect(event?.kind === 'emit' ? event.payload : undefined).toMatchObject({
      code: 'MEDIA_APPEND_FAILED',
      fatal: true,
      context: {
        declaredType: 'video/mp4; codecs="avc1.4d401f"',
        probedType: 'video/mp4; codecs="avc1.64001f"',
      },
    });
  });
});
