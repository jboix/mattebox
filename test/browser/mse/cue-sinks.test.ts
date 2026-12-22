import { describe, expect, it } from 'vitest';
import { createMetadataSink } from '../../../src/kernel/sinks/metadata-sink.js';
import { createTextTrackSink } from '../../../src/kernel/sinks/text-track-sink.js';

const meta = {
  trackId: 't-de',
  renditionId: 'subs-1',
  contentType: 'text' as const,
  seq: 0,
  start: 0,
  duration: 6,
  isInit: false,
};

describe('cue sinks', () => {
  it('text goes to a native TextTrack and reports coverage as ranges', () => {
    const el = document.createElement('video');
    const sink = createTextTrackSink({ element: el });

    // Without a parser the segment is consumed and covered, no cues.
    expect(sink.accept('t-de', new ArrayBuffer(16), meta)).toEqual([]);
    expect(sink.ranges('t-de')).toEqual([{ start: 0, end: 6 }]);

    sink.handleEmitCues('t-de', [
      { id: 'c1', start: 1, end: 2, text: 'Grüezi' },
      { start: 3, end: 4, text: 'mitenand' },
    ]);
    const native = sink.nativeTrack('t-de');
    expect(native?.cues?.length).toBe(2);
    expect(el.textTracks.length).toBe(1);
    expect(native?.kind).toBe('subtitles');

    sink.clear('t-de', 0, 2.5);
    expect(native?.cues?.length).toBe(1);
    expect(sink.ranges('t-de')).toEqual([{ start: 2.5, end: 6 }]);
  });

  it('declare creates the native track ahead of any segment, once', () => {
    const el = document.createElement('video');
    const sink = createTextTrackSink({ element: el });
    const first = sink.declare('t-de');
    expect(el.textTracks.length).toBe(1);
    expect(sink.declare('t-de')).toBe(first);
    expect(sink.nativeTrack('t-de')).toBe(first);
    // A segment for a declared track lands on the same native track.
    sink.accept('t-de', new ArrayBuffer(16), meta);
    expect(el.textTracks.length).toBe(1);
  });

  it('retire takes a track off the element; dispose takes them all, idempotently', () => {
    const el = document.createElement('video');
    const page = el.addTextTrack('subtitles', 'From the page');
    const sink = createTextTrackSink({ element: el });
    const labels = (): string[] => [...el.textTracks].map((t) => t.label).sort();
    sink.handleEmitCues('t-de', [{ start: 1, end: 2, text: 'eins' }]);
    sink.handleEmitCues('t-fr', [{ start: 1, end: 2, text: 'un' }]);
    sink.declare('t-de').mode = 'showing';
    expect(sink.trackIds()).toEqual(['t-de', 't-fr']);

    sink.retire('t-de');
    expect(labels()).toEqual(['From the page', 'mattebox:t-fr']);
    expect(sink.trackIds()).toEqual(['t-fr']);
    expect(sink.nativeTrack('t-de')).toBeNull();

    sink.dispose();
    sink.dispose();
    expect(sink.trackIds()).toEqual([]);
    expect([...el.textTracks]).toEqual([page]);
    expect(el.querySelector('track')).toBeNull();
  });

  it('keeps the cues added before the file of the track loads, without the ones cleared', async () => {
    const el = document.createElement('video');
    const sink = createTextTrackSink({ element: el });
    const track = sink.declare('t-de');
    const loaded = new Promise((resolve) => {
      el.querySelector('track')?.addEventListener('load', resolve, { once: true });
    });
    sink.handleEmitCues('t-de', [
      { start: 1, end: 2, text: 'eins' },
      { start: 3, end: 4, text: 'zwei' },
      { start: 5, end: 6, text: 'drei' },
    ]);
    sink.clear('t-de', 0, 2.5);
    await loaded;
    const texts = (): string[] => [...(track.cues ?? [])].map((cue) => (cue as VTTCue).text);
    expect(texts()).toEqual(['zwei', 'drei']);
    sink.clear('t-de', 0, 4.5);
    expect(texts()).toEqual(['drei']);
  });

  it('keeps the cues of a track that is disabled at once and shown later', async () => {
    const el = document.createElement('video');
    const sink = createTextTrackSink({ element: el });
    const track = sink.declare('t-de');
    track.mode = 'disabled';
    await new Promise((resolve) => setTimeout(resolve, 50));
    track.mode = 'showing';
    sink.handleEmitCues('t-de', [{ start: 1, end: 2, text: 'eins' }]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(track.cues?.length).toBe(1);
    expect(track.mode).toBe('showing');
  });

  it('a parser turns accepted bytes into an emitCues effect', () => {
    const el = document.createElement('video');
    const sink = createTextTrackSink({
      element: el,
      parse: (data, m) => [{ start: m.start, end: m.start + 1, text: `${data.byteLength}b` }],
    });
    const effects = sink.accept('t-de', new ArrayBuffer(16), meta);
    expect(effects).toEqual([
      { kind: 'emitCues', trackId: 't-de', cues: [{ start: 0, end: 1, text: '16b' }] },
    ]);
  });

  it('metadata uses a metadata-kind track through the same machinery', () => {
    const el = document.createElement('video');
    const sink = createMetadataSink({ element: el });
    sink.accept('id3', new ArrayBuffer(4), { ...meta, trackId: 'id3', contentType: 'metadata' });
    sink.handleEmitCues('id3', [{ start: 0, end: 0.1, payload: { key: 'TIT2' } }]);
    expect(sink.nativeTrack('id3')?.kind).toBe('metadata');
    expect(sink.nativeTrack('id3')?.cues?.length).toBe(1);
    expect(sink.contentType).toBe('metadata');
  });
});
