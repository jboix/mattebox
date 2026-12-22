/**
 * Text as a peer media pipeline: cues go to a native TextTrack, because the
 * browser's renderer, styling, and caption UI come free. This sink accepts
 * segment bytes like any other sink; turning bytes into cues is a parser's
 * job (text-webvtt, Stage 12), so without a registered parser a segment is
 * consumed but yields no cues.
 */
import type { ContentType, TimeRange, TimeRangesSnapshot, TrackId } from '../../types/ir.js';
import type { CueDescriptor, Effect } from '../../types/messages.js';
import type { Sink } from '../../types/sink.js';
import type { ParserFn } from '../../types/stage.js';

export type CueContentType = Extract<ContentType, 'text' | 'metadata'>;

export interface CueSinkDeps {
  readonly element: HTMLMediaElement;
  /** bytes to cues. Absent until a text stage registers one. */
  readonly parse?: ParserFn;
  /** TextTrack label prefix, visible in browser UIs. */
  readonly label?: string;
}

export interface CueSink<C extends CueContentType> extends Sink<C> {
  /** The handler for the emitCues effect. Register with the effect runner. */
  handleEmitCues(trackId: TrackId, cues: readonly CueDescriptor[]): void;
  /**
   * Creates the native track for a trackId ahead of any segment, so the
   * browser's caption menu lists it before it is ever selected. Idempotent;
   * returns the native track either way.
   */
  declare(trackId: TrackId): TextTrack;
  /** The native track backing a trackId, for tests and track UIs. */
  nativeTrack(trackId: TrackId): TextTrack | null;
  /** Every trackId with a native track. */
  trackIds(): readonly TrackId[];
  /**
   * Releases one track: the native track leaves the element with its cues,
   * and the sink forgets it.
   */
  retire(trackId: TrackId): void;
  /** Retires every track. The teardown path; idempotent. */
  dispose(): void;
}

interface TrackEntry {
  readonly native: NativeTrack;
  coverage: TimeRange[];
  readonly ids: Set<string>;
}

/**
 * Applies the WebVTT settings string's known keys onto a native cue
 * (WebVTT §4.3). `line` and `position` may carry an alignment after a comma;
 * a browser without `lineAlign` or `positionAlign` ignores it.
 */
function applySettings(cue: VTTCue, settings: string | undefined): void {
  if (settings === undefined) return;
  const loose = cue as unknown as Record<string, unknown>;
  for (const part of settings.split(/\s+/)) {
    const [key, setting] = part.split(':');
    if (setting === undefined) continue;
    const [value, alignment] = setting.split(',') as [string, string | undefined];
    const percent = value.endsWith('%') ? Number(value.slice(0, -1)) : null;
    switch (key) {
      case 'line':
        cue.line = percent ?? Number(value);
        if (percent !== null) cue.snapToLines = false;
        if (alignment !== undefined) loose.lineAlign = alignment;
        break;
      case 'position':
        if (percent !== null) cue.position = percent;
        if (alignment !== undefined) loose.positionAlign = alignment;
        break;
      case 'size':
        if (percent !== null) cue.size = percent;
        break;
      case 'align':
        cue.align = value as AlignSetting;
        break;
      case 'vertical':
        cue.vertical = value as DirectionSetting;
        break;
      default:
        break;
    }
  }
}

function mergeRange(coverage: TimeRange[], added: TimeRange): TimeRange[] {
  const merged: TimeRange[] = [];
  let pending = added;
  for (const range of [...coverage].sort((a, b) => a.start - b.start)) {
    if (range.end < pending.start || range.start > pending.end) {
      merged.push(range);
    } else {
      pending = {
        start: Math.min(range.start, pending.start),
        end: Math.max(range.end, pending.end),
      };
    }
  }
  merged.push(pending);
  return merged.sort((a, b) => a.start - b.start);
}

/** A native text track the engine made, and can take off the element again. */
export interface NativeTrack {
  readonly track: TextTrack;
  add(cue: TextTrackCue): void;
  drop(cue: TextTrackCue): void;
  /** Drops every cue. */
  empty(): void;
  /** Takes the track off the element. Idempotent. */
  remove(): void;
}

/**
 * Adds a native track to the element, `hidden`. The track is a `<track>`
 * child, because the element cannot remove a track from `addTextTrack`: it
 * would stay in the caption menu of the next source, empty.
 *
 * The file is an empty WebVTT. Chromium can leave a track without `src` out
 * of its caption menu, and Safari flashes when such a track is shown.
 * Chromium and WebKit drop the cues a track holds when its file loads, so
 * the cues added before that are added again after it.
 */
export function createNativeTrack(
  element: HTMLMediaElement,
  kind: TextTrackKind,
  label: string,
  lang = '',
): NativeTrack {
  const node = element.ownerDocument.createElement('track');
  node.kind = kind;
  node.label = label;
  node.srclang = lang;
  node.src = 'data:text/vtt,WEBVTT';
  element.appendChild(node);
  const { track } = node;
  // A mode set by script keeps the browser from choosing the track itself.
  track.mode = 'hidden';

  /** The cues added before the file settled; null from then on. */
  let early: Set<TextTrackCue> | null = new Set();
  const settle = (): void => {
    const cues = early;
    early = null;
    if (cues !== null) for (const cue of cues) track.addCue(cue);
  };
  // `error` is a page whose policy blocks `data:` files. The track works the same.
  node.addEventListener('load', settle);
  node.addEventListener('error', settle);

  function empty(): void {
    early?.clear();
    const { mode } = track;
    // `cues` reads null while disabled.
    if (mode === 'disabled') track.mode = 'hidden';
    const { cues } = track;
    for (let i = (cues?.length ?? 0) - 1; i >= 0; i -= 1) {
      track.removeCue(cues?.[i] as TextTrackCue);
    }
    if (mode === 'disabled') track.mode = mode;
  }

  return {
    track,
    add(cue) {
      early?.add(cue);
      track.addCue(cue);
    },
    drop(cue) {
      early?.delete(cue);
      // The load of the file may have dropped it already.
      if (cue.track === track) track.removeCue(cue);
    },
    empty,
    remove() {
      empty();
      early = null;
      track.mode = 'disabled';
      node.remove();
    },
  };
}

export function createCueSink<C extends CueContentType>(
  contentType: C,
  kind: TextTrackKind,
  deps: CueSinkDeps,
): CueSink<C> {
  const tracks = new Map<TrackId, TrackEntry>();

  function retire(trackId: TrackId): void {
    const entry = tracks.get(trackId);
    if (entry === undefined) return;
    entry.native.remove();
    tracks.delete(trackId);
  }

  function ensure(trackId: TrackId): TrackEntry {
    let entry = tracks.get(trackId);
    if (entry === undefined) {
      const native = createNativeTrack(
        deps.element,
        kind,
        `${deps.label ?? 'mattebox'}:${trackId}`,
      );
      entry = { native, coverage: [], ids: new Set() };
      tracks.set(trackId, entry);
    }
    return entry;
  }

  return {
    contentType,
    accept(trackId, data, meta): readonly Effect[] {
      const entry = ensure(trackId);
      if (!meta.isInit) {
        entry.coverage = mergeRange(entry.coverage, {
          start: meta.start,
          end: meta.start + meta.duration,
        });
      }
      if (deps.parse === undefined) return [];
      const cues = deps.parse(new Uint8Array(data), meta);
      if (cues.length === 0) return [];
      return [{ kind: 'emitCues', trackId, cues }];
    },
    ranges(trackId): TimeRangesSnapshot {
      return tracks.get(trackId)?.coverage ?? [];
    },
    clear(trackId, start, end): readonly Effect[] {
      // Cue removal has no effect kind: unlike appendBuffer it needs no
      // serialization against a hardware pipeline, so it happens here, and
      // the returned effect list is empty by design.
      const entry = tracks.get(trackId);
      if (entry === undefined) return [];
      const { cues } = entry.native.track;
      if (cues !== null) {
        for (let i = cues.length - 1; i >= 0; i -= 1) {
          const cue = cues[i];
          if (cue !== undefined && cue.startTime >= start && cue.endTime <= end) {
            entry.native.drop(cue);
            if (cue.id !== '') entry.ids.delete(cue.id);
          }
        }
      }
      entry.coverage = entry.coverage.flatMap((range) => {
        if (range.end <= start || range.start >= end) return [range];
        const kept: TimeRange[] = [];
        if (range.start < start) kept.push({ start: range.start, end: start });
        if (range.end > end) kept.push({ start: end, end: range.end });
        return kept;
      });
      return [];
    },
    handleEmitCues(trackId, cues) {
      const entry = ensure(trackId);
      for (const cue of cues) {
        // Re-delivered segments re-emit their cues; identity dedups them.
        if (cue.id !== undefined && entry.ids.has(cue.id)) continue;
        const vtt = new VTTCue(cue.start, cue.end, cue.text ?? '');
        if (cue.id !== undefined) {
          vtt.id = cue.id;
          entry.ids.add(cue.id);
        }
        try {
          applySettings(vtt, cue.settings);
        } catch {
          // A value this browser rejects keeps its default.
        }
        // A parser's raw form (TTML styles, ID3 frames), for a page that reads more than the text.
        if (cue.payload !== undefined)
          (vtt as unknown as { payload: unknown }).payload = cue.payload;
        entry.native.add(vtt);
      }
    },
    declare(trackId) {
      return ensure(trackId).native.track;
    },
    nativeTrack(trackId) {
      return tracks.get(trackId)?.native.track ?? null;
    },
    trackIds() {
      return [...tracks.keys()];
    },
    retire,
    dispose() {
      for (const trackId of [...tracks.keys()]) retire(trackId);
    },
  };
}

/** Subtitles and captions to a native TextTrack. */
export function createTextTrackSink(deps: CueSinkDeps): CueSink<'text'> {
  return createCueSink('text', 'subtitles', deps);
}
