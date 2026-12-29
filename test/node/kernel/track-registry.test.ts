import { describe, expect, it } from 'vitest';
import type { ContentType } from '../../../src/index.js';
import { createBus } from '../../../src/kernel/bus.js';
import { createEffectRunner } from '../../../src/kernel/effects.js';
import { createReducer, initialState } from '../../../src/kernel/reducer.js';
import { createTrackRegistry } from '../../../src/kernel/track-registry.js';
import { vodFixture } from './helpers.js';

function stack(
  sinks: ContentType[],
  decodable?: (type: string) => boolean,
  formats: ReadonlyArray<readonly [ContentType, string]> = [],
) {
  const reducer = createReducer([], undefined, decodable !== undefined ? { decodable } : {});
  const bus = createBus({ reducer, initial: initialState(), now: () => 0 });
  const runner = createEffectRunner();
  runner.register('emit', (effect) => {
    bus.emitEvent(effect.event, effect.payload);
    return undefined;
  });
  bus.setEffectSink((effects) => runner.run(effects));
  const registry = createTrackRegistry({
    getState: () => bus.getState(),
    dispatch: (cmd) => bus.dispatch(cmd),
    emitEvent: (event, payload) => bus.emitEvent(event, payload),
    hasSink: (contentType) => sinks.includes(contentType),
    plays: (contentType, mimeType) => formats.some(([c, m]) => c === contentType && m === mimeType),
  });
  return { bus, registry };
}

describe('track registry', () => {
  it('enumerates tracks from the presentation and reports the active one', () => {
    const { bus, registry } = stack(['video', 'audio']);
    expect(registry.all).toEqual([]);

    bus.absorb({ type: 'MANIFEST_LOADED', presentation: vodFixture });
    expect(registry.all.map((t) => t.id)).toEqual(['v', 'a']);
    // Default activation picked the first track per media content type.
    expect(registry.audio.active?.id).toBe('a');
    expect(registry.video.active?.id).toBe('v');

    registry.audio.select('a');
    expect(registry.audio.active?.id).toBe('a');
    expect(registry.audio.active?.lang).toBe('de');
  });

  it('refuses a trick track, which only the trick-play stage selects', () => {
    const { bus, registry } = stack(['video', 'audio']);
    const period = vodFixture.periods[0] as (typeof vodFixture.periods)[number];
    const video = period.tracks[0] as (typeof period.tracks)[number];
    const trick = { ...video, id: 'v-trick', role: 'trick' };
    bus.absorb({
      type: 'MANIFEST_LOADED',
      presentation: { ...vodFixture, periods: [{ ...period, tracks: [...period.tracks, trick] }] },
    });
    const rejections: unknown[] = [];
    bus.on('command:rejected', (payload) => rejections.push(payload));
    registry.video.select('v-trick');
    expect(registry.video.active?.id).toBe('v');
    expect(rejections).toEqual([{ command: 'SELECT_TRACK', reason: 'trick track: v-trick' }]);
  });

  it('emits tracks:changed when the presentation changes', () => {
    const { bus } = stack(['video']);
    const events: unknown[] = [];
    bus.on('tracks:changed', (payload) => events.push(payload));
    bus.absorb({ type: 'MANIFEST_LOADED', presentation: vodFixture });
    expect(events).toEqual([{ available: ['v', 'a'] }]);
  });

  it('a track without a registered sink is listed in `all` only', () => {
    // Only a video sink: audio exists in the manifest but cannot render.
    const { bus, registry } = stack(['video']);
    bus.absorb({ type: 'MANIFEST_LOADED', presentation: vodFixture });

    expect(registry.all.map((t) => t.id)).toContain('a');
    expect(registry.video.available.map((t) => t.id)).toEqual(['v']);
    expect(registry.audio.available).toEqual([]);

    const rejections: unknown[] = [];
    bus.on('command:rejected', (payload) => rejections.push(payload));
    registry.audio.select('a');
    expect(rejections).toEqual([
      { command: 'SELECT_TRACK', reason: "no sink registered for 'audio'" },
    ]);
    // Default activation set audio at manifest time; the refused select
    // must not have dispatched anything on top of it.
    expect(bus.getState().tracks.active.get('audio')).toBe('a');
  });

  it('rejects an unknown track id', () => {
    const { bus, registry } = stack(['video']);
    bus.absorb({ type: 'MANIFEST_LOADED', presentation: vodFixture });
    const rejections: unknown[] = [];
    bus.on('command:rejected', (payload) => rejections.push(payload));
    registry.audio.select('ghost');
    expect(rejections).toEqual([{ command: 'SELECT_TRACK', reason: 'unknown audio track: ghost' }]);
  });

  it('a track the browser cannot decode is listed in `all` only', () => {
    // A browser without AC-3: the AC-3 audio track stays listed for diagnostics.
    const { bus, registry } = stack(['video', 'audio'], (type) => !type.includes('ac-3'));
    const period = vodFixture.periods[0] as (typeof vodFixture.periods)[number];
    const audio = period.tracks[1] as (typeof period.tracks)[number];
    const ac3 = {
      ...audio,
      id: 'a-ac3',
      renditions: audio.renditions.map((r) => ({ ...r, id: 'a-ac3-1', codecs: 'ac-3' })),
    };
    const trick = { ...(period.tracks[0] as typeof audio), id: 'v-trick', role: 'trick' };
    bus.absorb({
      type: 'MANIFEST_LOADED',
      presentation: {
        ...vodFixture,
        periods: [{ ...period, tracks: [...period.tracks, ac3, trick] }],
      },
    });
    expect(registry.all.map((t) => t.id)).toEqual(['v', 'a', 'a-ac3', 'v-trick']);
    expect(registry.audio.available.map((t) => t.id)).toEqual(['a']);
    expect(registry.video.available.map((t) => t.id)).toEqual(['v']);
  });

  it('a cue track needs a stage for its format, not only a sink', () => {
    // A text sink and a WebVTT stage: a TTML track is listed in `all` only.
    const { bus, registry } = stack(['video', 'audio', 'text'], undefined, [['text', 'text/vtt']]);
    const period = vodFixture.periods[0] as (typeof vodFixture.periods)[number];
    const text = (id: string, mimeType: string) => ({
      id,
      contentType: 'text' as const,
      mimeType,
      protection: null,
      renditions: [],
    });
    bus.absorb({
      type: 'MANIFEST_LOADED',
      presentation: {
        ...vodFixture,
        periods: [
          {
            ...period,
            tracks: [
              ...period.tracks,
              text('t-vtt', 'text/vtt'),
              text('t-ttml', 'application/ttml+xml'),
            ],
          },
        ],
      },
    });
    expect(registry.text.available.map((t) => t.id)).toEqual(['t-vtt']);
    const rejections: unknown[] = [];
    bus.on('command:rejected', (payload) => rejections.push(payload));
    registry.text.select('t-ttml');
    expect(rejections).toEqual([
      { command: 'SELECT_TRACK', reason: "no stage plays 'application/ttml+xml'" },
    ]);
  });

  describe('per content type', () => {
    const formats = [['text', 'text/vtt']] as const;
    const period = vodFixture.periods[0] as (typeof vodFixture.periods)[number];
    const text = (id: string, mimeType: string) => ({
      id,
      contentType: 'text' as const,
      mimeType,
      protection: null,
      renditions: [],
    });
    const presentation = {
      ...vodFixture,
      periods: [
        {
          ...period,
          tracks: [
            ...period.tracks,
            text('t-vtt', 'text/vtt'),
            text('t-ttml', 'application/ttml+xml'),
          ],
        },
      ],
    };

    it('lists the tracks of its type that can play', () => {
      const { bus, registry } = stack(['video', 'audio', 'text'], undefined, formats);
      expect(registry.audio.available).toEqual([]);
      bus.absorb({ type: 'MANIFEST_LOADED', presentation });
      expect(registry.video.available.map((t) => t.id)).toEqual(['v']);
      expect(registry.audio.available.map((t) => t.id)).toEqual(['a']);
      expect(registry.text.available.map((t) => t.id)).toEqual(['t-vtt']);
      expect(registry.metadata.available).toEqual([]);
    });

    it('selects a track, reports it, and turns text off', () => {
      const { bus, registry } = stack(['video', 'audio', 'text'], undefined, formats);
      bus.absorb({ type: 'MANIFEST_LOADED', presentation });
      expect(registry.text.active).toBeNull();
      registry.text.select('t-vtt');
      expect(registry.text.active?.id).toBe('t-vtt');
      expect(registry.audio.active?.id).toBe('a');
      registry.text.off();
      expect(registry.text.active).toBeNull();
      expect(registry.audio.active?.id).toBe('a');
    });

    it('rejects the id of another type', () => {
      const { bus, registry } = stack(['video', 'audio', 'text'], undefined, formats);
      bus.absorb({ type: 'MANIFEST_LOADED', presentation });
      const rejections: unknown[] = [];
      bus.on('command:rejected', (payload) => rejections.push(payload));
      registry.audio.select('t-vtt');
      expect(registry.text.active).toBeNull();
      expect(registry.audio.active?.id).toBe('a');
      expect(rejections).toEqual([
        { command: 'SELECT_TRACK', reason: 'unknown audio track: t-vtt' },
      ]);
    });
  });
});
