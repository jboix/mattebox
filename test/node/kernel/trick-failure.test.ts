/**
 * A failure while an I-frame track stands in for the video track. A scan or
 * a scrub is an accessory: what would end playback ends the I-frame track
 * instead, and the stream behind it plays on. Outside a scan or a scrub the
 * same failures stay fatal.
 */
import { describe, expect, it } from 'vitest';
import type { Effect, KernelState, Presentation } from '../../../src/index.js';
import { createReducer, initialState } from '../../../src/kernel/reducer.js';
import type { MatteboxError } from '../../../src/types/error.js';
import { deepFreeze } from './helpers.js';

const URL_ = 'https://cdn.example/master.m3u8';

function segments(prefix: string) {
  return Array.from({ length: 30 }, (_, seq) => ({
    seq,
    start: seq * 4,
    duration: 4,
    url: `https://cdn.example/${prefix}/${seq}.m4s`,
  }));
}

const presentation: Presentation = {
  id: 'vod-trick',
  isLive: false,
  duration: 120,
  couplings: [],
  periods: [
    {
      id: 'p0',
      start: 0,
      tracks: [
        {
          id: 'v',
          contentType: 'video',
          mimeType: 'video/mp4',
          protection: null,
          renditions: [
            {
              id: 'v-1',
              bitrate: 800_000,
              codecs: 'avc1.64001f',
              mimeType: 'video/mp4',
              init: { url: 'https://cdn.example/v/init.mp4' },
              segments: segments('v'),
            },
          ],
        },
        {
          id: 'v-trick',
          contentType: 'video',
          mimeType: 'video/mp4',
          role: 'trick',
          protection: null,
          renditions: [
            {
              id: 't-1',
              bitrate: 80_000,
              codecs: 'avc1.64001f',
              mimeType: 'video/mp4',
              init: { url: 'https://cdn.example/t/init.mp4' },
              segments: segments('t'),
            },
          ],
        },
      ],
    },
  ],
};

const reduce = createReducer([], undefined, { decodable: () => true });

const DECODE: MatteboxError = {
  category: 'media',
  code: 'MEDIA_DECODE_ERROR',
  fatal: true,
  recoverable: false,
  context: { mediaError: 'MEDIA_ERR_DECODE', message: '' },
};

const NOT_FOUND: MatteboxError = {
  category: 'network',
  code: 'NETWORK_HTTP_STATUS',
  fatal: false,
  recoverable: true,
};

/** Loaded and playing the main track at 42 seconds, its buffer open. */
function playing(): KernelState {
  let state = initialState();
  [state] = reduce(state, { type: 'ATTACH', element: {} as HTMLMediaElement });
  [state] = reduce(state, { type: 'LOAD', url: URL_ });
  [state] = reduce(state, { type: 'MANIFEST_LOADED', presentation });
  [state] = reduce(state, {
    type: 'SOURCEBUFFER_CREATED',
    sbId: 'sb:video',
    codecs: 'video/mp4; codecs="avc1.64001f"',
  });
  [state] = reduce(state, { type: 'TIME_UPDATE', currentTime: 42, buffered: [] });
  return state;
}

/** The same, with the I-frame track selected as a scan or a scrub selects it. */
function scanning(): KernelState {
  const [state] = reduce(playing(), { type: 'SELECT_TRACK', trackId: 'v-trick', apply: 'now' });
  expect(state.tracks.active.get('video')).toBe('v-trick');
  expect(state.tracks.behindTrick).toBe('v');
  return state;
}

function errors(effects: readonly Effect[]) {
  return effects.flatMap((effect) =>
    effect.kind === 'emit' && effect.event === 'error' ? [effect.payload] : [],
  );
}

function kinds(effects: readonly Effect[]): string[] {
  return effects.map((effect) => effect.kind);
}

describe('a media element error', () => {
  it('while the I-frame track shows, rebuilds the source on the track behind it', () => {
    const before = deepFreeze(scanning());
    const [state, effects] = reduce(before, { type: 'MEDIA_ERROR', error: DECODE });

    expect(state.lifecycle.phase).toBe('ready');
    expect(state.tracks.active.get('video')).toBe('v');
    expect(state.tracks.behindTrick).toBeUndefined();
    expect(state.tracks.trickFailed).toBe(true);
    expect(state.playback.currentTime).toBe(42);
    // The buffers went with the media source.
    expect(state.buffers.size).toBe(0);
    expect(state.timeline.periodOffsets.size).toBe(0);

    // Reported as it was, but not fatal, and naming the I-frame track.
    expect(errors(effects)).toEqual([
      {
        category: 'media',
        code: 'MEDIA_DECODE_ERROR',
        fatal: false,
        recoverable: true,
        context: { mediaError: 'MEDIA_ERR_DECODE', message: '' },
        trackId: 'v-trick',
      },
    ]);
    // What was in flight for the old buffers stops.
    expect(kinds(effects).filter((kind) => kind === 'abort')).toHaveLength(
      before.scheduling.inflight.size,
    );
    // A fresh media source with the duration, the playhead where it was,
    // and a buffer and an init segment for the main track.
    const order = kinds(effects).filter((kind) => kind !== 'abort' && kind !== 'emit');
    expect(order.slice(0, 3)).toEqual(['resetSource', 'setDuration', 'seekElement']);
    expect(effects).toContainEqual({ kind: 'seekElement', to: 42 });
    expect(effects).toContainEqual({
      kind: 'emit',
      event: 'tracks:selected',
      payload: { contentType: 'video', trackId: 'v' },
    });
    expect(effects).toContainEqual({
      kind: 'createSourceBuffer',
      sbId: 'sb:video',
      codecs: 'video/mp4; codecs="avc1.64001f"',
    });
    expect(effects).toContainEqual(
      expect.objectContaining({ kind: 'fetch', url: 'https://cdn.example/v/init.mp4' }),
    );
  });

  it('outside a scan or a scrub is fatal, as before', () => {
    const [state, effects] = reduce(playing(), { type: 'MEDIA_ERROR', error: DECODE });
    expect(state.lifecycle.phase).toBe('error');
    expect(state.tracks.trickFailed).toBeUndefined();
    expect(errors(effects)).toEqual([expect.objectContaining({ fatal: true })]);
    expect(kinds(effects)).not.toContain('resetSource');
  });

  it('is fatal on the normal stream after the I-frame track failed', () => {
    const [left] = reduce(scanning(), { type: 'MEDIA_ERROR', error: DECODE });
    const [state, effects] = reduce(left, { type: 'MEDIA_ERROR', error: DECODE });
    expect(state.lifecycle.phase).toBe('error');
    expect(errors(effects)).toEqual([expect.objectContaining({ fatal: true })]);
  });
});

describe('an append the buffer refuses', () => {
  const failure = {
    type: 'SOURCEBUFFER_ERROR',
    sbId: 'sb:video',
    error: { category: 'media', code: 'MEDIA_APPEND_FAILED', fatal: false, recoverable: true },
  } as const;

  it('while the I-frame track shows, ends the I-frame track on the first failure', () => {
    // The element's own decode error follows a refused append. Waiting for
    // it would leave it to the normal stream when the scrub ends first.
    const [state, effects] = reduce(deepFreeze(scanning()), failure);
    expect(state.lifecycle.phase).toBe('ready');
    expect(state.tracks.active.get('video')).toBe('v');
    expect(state.tracks.trickFailed).toBe(true);
    expect(state.bufferErrors.size).toBe(0);
    expect(errors(effects)).toEqual([
      {
        category: 'media',
        code: 'MEDIA_APPEND_FAILED',
        fatal: false,
        recoverable: true,
        sbId: 'sb:video',
        trackId: 'v-trick',
      },
    ]);
    expect(kinds(effects)).toContain('resetSource');
  });

  it('on another buffer than the video one counts its failures, as before', () => {
    const [state, effects] = reduce(scanning(), { ...failure, sbId: 'sb:audio' });
    expect(state.tracks.active.get('video')).toBe('v-trick');
    expect(state.bufferErrors.get('sb:audio')).toBe(1);
    expect(errors(effects)).toEqual([expect.objectContaining({ fatal: false, sbId: 'sb:audio' })]);
    expect(kinds(effects)).not.toContain('resetSource');
  });

  it('outside a scan or a scrub is fatal at the third failure, as before', () => {
    let state = playing();
    let effects: readonly Effect[] = [];
    for (let i = 0; i < 2; i += 1) {
      [state, effects] = reduce(state, failure);
      expect(state.lifecycle.phase).toBe('ready');
      expect(errors(effects)).toEqual([expect.objectContaining({ fatal: false })]);
    }
    [state, effects] = reduce(state, failure);
    expect(state.lifecycle.phase).toBe('error');
    expect(errors(effects)).toEqual([
      expect.objectContaining({ fatal: true, consecutiveFailures: 3 }),
    ]);
    expect(kinds(effects)).not.toContain('resetSource');
  });
});

describe('a failure that ends playback for another reason', () => {
  it('while the I-frame track shows, ends the I-frame track instead', () => {
    // The evictor gave up on a full buffer: fatal on the normal stream.
    const [state, effects] = reduce(scanning(), {
      type: 'SOURCEBUFFER_ERROR',
      sbId: 'sb:video',
      error: { category: 'media', code: 'MEDIA_QUOTA_EXCEEDED', fatal: true, recoverable: false },
    });
    expect(state.lifecycle.phase).toBe('ready');
    expect(state.tracks.trickFailed).toBe(true);
    expect(errors(effects)).toEqual([
      expect.objectContaining({ code: 'MEDIA_QUOTA_EXCEEDED', fatal: false, trackId: 'v-trick' }),
    ]);
  });
});

describe('an I-frame range or playlist that fails to load', () => {
  it('returns to the track behind the I-frame track without a rebuild', () => {
    const before = deepFreeze(scanning());
    const [state, effects] = reduce(before, {
      type: 'SEGMENT_FAILED',
      trackId: 'v-trick',
      seq: 10,
      status: 404,
      renditionId: 't-1',
      error: NOT_FOUND,
    });
    expect(state.lifecycle.phase).toBe('ready');
    expect(state.tracks.active.get('video')).toBe('v');
    expect(state.tracks.behindTrick).toBeUndefined();
    expect(state.tracks.trickFailed).toBe(true);
    expect(errors(effects)).toEqual([
      {
        category: 'network',
        code: 'NETWORK_HTTP_STATUS',
        fatal: false,
        recoverable: true,
        trackId: 'v-trick',
        seq: 10,
        status: 404,
      },
    ]);
    // The element is sound: the buffer empties, and the element seeks to
    // its own position when the removal ends.
    expect(kinds(effects)).not.toContain('resetSource');
    expect(effects).toContainEqual({
      kind: 'remove',
      sbId: 'sb:video',
      start: 0,
      end: Number.POSITIVE_INFINITY,
      restart: true,
    });
  });

  it('counts for a playlist fetch that names an I-frame rendition', () => {
    const [state] = reduce(scanning(), {
      type: 'SEGMENT_FAILED',
      trackId: 'hls:playlist:https://cdn.example/t/iframes.m3u8',
      seq: -1,
      renditionId: 't-1',
      error: NOT_FOUND,
    });
    expect(state.tracks.active.get('video')).toBe('v');
    expect(state.tracks.trickFailed).toBe(true);
  });

  it('leaves a failure of the normal stream to its own course', () => {
    const [state, effects] = reduce(playing(), {
      type: 'SEGMENT_FAILED',
      trackId: 'v',
      seq: 10,
      status: 404,
      renditionId: 'v-1',
      error: NOT_FOUND,
    });
    expect(state.tracks.trickFailed).toBeUndefined();
    expect(errors(effects)).toEqual([expect.objectContaining({ trackId: 'v', fatal: false })]);
    expect(kinds(effects)).not.toContain('remove');
  });
});

describe('an I-frame track that failed', () => {
  it('is refused until the source changes', () => {
    const [left] = reduce(scanning(), { type: 'MEDIA_ERROR', error: DECODE });
    const [state, effects] = reduce(left, {
      type: 'SELECT_TRACK',
      trackId: 'v-trick',
      apply: 'now',
    });
    expect(state.tracks.active.get('video')).toBe('v');
    expect(effects).toEqual([
      {
        kind: 'emit',
        event: 'command:rejected',
        payload: { command: 'SELECT_TRACK', reason: 'failed trick track: v-trick' },
      },
    ]);

    let next = state;
    [next] = reduce(next, { type: 'UNLOAD' });
    expect(next.tracks.trickFailed).toBeUndefined();
    [next] = reduce(next, { type: 'LOAD', url: URL_ });
    [next] = reduce(next, { type: 'MANIFEST_LOADED', presentation });
    [next] = reduce(next, { type: 'SELECT_TRACK', trackId: 'v-trick', apply: 'now' });
    expect(next.tracks.active.get('video')).toBe('v-trick');
  });
});
