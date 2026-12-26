/**
 * The pure kernel reducer. reduce(state, msg) returns [nextState, effects]
 * and nothing else: no clocks, no randomness, no I/O. Time enters as fields
 * on facts; effect tokens come from a counter in state.
 *
 * A command may be rejected: unchanged state plus an emit effect describing
 * the rejection. A fact is never rejected: facts that make no sense in the
 * current state are absorbed and ignored, because the world already moved.
 */

import type { MatteboxError } from '../types/error.js';
import type {
  Presentation,
  Rendition,
  RenditionId,
  TimeRange,
  TimeRangesSnapshot,
  Track,
} from '../types/ir.js';
import type {
  AppendedSegment,
  BufferState,
  InflightRequest,
  KernelConfig,
  KernelState,
  Reducer,
  SbId,
  SliceReducer,
} from '../types/kernel.js';
import { APPENDED_MEMORY } from '../types/kernel.js';
import type { Command, Effect, Fact, Message, Serializable } from '../types/messages.js';
import type { MediaTimeProbe } from '../types/stage.js';
import { tickAfter } from './effects.js';
import { cueFormat, normalizeMimeType, typeString } from './mime.js';
import { findRendition, findTrackSite, isMainPicture, isTrick } from './presentation.js';
import { applyRefresh } from './refresh.js';
import type { AbrChooser, SwitchPolicy } from './rendition-select.js';
import {
  activeAudio,
  audioGroup,
  audioInGroup,
  availableGroups,
  canSwitchTo,
  codecFamily,
  createArbiter,
  planPinApply,
  withDeadGroups,
} from './rendition-select.js';
import type { ScheduleTrackInput } from './scheduler.js';
import { bufferedEndFrom, reachesEnd, schedule } from './scheduler.js';
import type { MediaContentType } from './sinks/mse-sink.js';
import { sbIdFor } from './sinks/mse-sink.js';
import { reconciledOffset, segmentAtTime } from './timeline.js';
import { DEFAULT_TRACE_CAPACITY } from './trace.js';

/**
 * The default tuning. Every value is overridable through the `config`
 * parameters of `initialState` and `createReducer`; these are starting
 * points, not policy.
 */
export const DEFAULT_KERNEL_CONFIG: KernelConfig = {
  // Small enough to ride out one odd sample.
  ewmaAlpha: 0.2,
  // Large enough that a collapse shows within two or three samples.
  ewmaFastAlpha: 0.6,
  // An init segment or playlist measures connection jitter, not bandwidth.
  ewmaMinSampleBytes: 10_000,
  // Three strikes: enough to ride out one transient, few enough that a
  // structurally unplayable track halts before the loop burns the network.
  bufferErrorLimit: 3,
  // Looser than the error breaker: a flush legitimately repeats a decision
  // once or twice; six identical ones in a row never happen. A seek starts
  // the count over.
  repeatFetchLimit: 5,
  backBufferSeconds: 30,
  bufferGoalSeconds: 30,
  manifestTimeoutMs: 10_000,
  traceCapacity: DEFAULT_TRACE_CAPACITY,
  // Long enough that a recovery stage's zero-delay commands apply first,
  // short enough that a retry without recovery still feels prompt.
  baseRetryDelayMs: 400,
};

export function resolveConfig(config?: Partial<KernelConfig>): KernelConfig {
  return { ...DEFAULT_KERNEL_CONFIG, ...config };
}

export function initialState(config?: Partial<KernelConfig>): KernelState {
  const cfg = resolveConfig(config);
  return {
    lifecycle: { phase: 'idle' },
    presentation: null,
    timeline: { periodOffsets: new Map(), discontinuitySeq: 0, reconciled: new Map() },
    buffers: new Map(),
    bufferErrors: new Map(),
    cues: new Map(),
    cueInits: new Map(),
    live: null,
    scheduling: { inflight: new Map(), bufferGoal: cfg.bufferGoalSeconds, tokenSeq: 0 },
    tracks: { active: new Map(), available: [] },
    quality: { version: 0, constraints: new Map(), pinned: null, active: null, appendLog: [] },
    stats: { throughputEwma: 0, throughputFastEwma: 0 },
    playback: { currentTime: 0, buffered: [], seeking: false },
  };
}

type Reduction = readonly [KernelState, readonly Effect[]];

/** Gap width treated as continuous when measuring buffered spans. */
const GAP_TOLERANCE = 0.25;

/** Drops one buffer's held init. */
function withoutPendingInit(
  pending: ReadonlyMap<SbId, RenditionId> | undefined,
  sbId: SbId,
): ReadonlyMap<SbId, RenditionId> | undefined {
  if (pending === undefined || !pending.has(sbId)) return pending;
  const next = new Map(pending);
  next.delete(sbId);
  return next.size === 0 ? undefined : next;
}

/** Writes held inits back into a scheduling slice; the field stays absent while empty. */
function withPendingInit(
  scheduling: KernelState['scheduling'],
  pending: ReadonlyMap<SbId, RenditionId> | undefined,
): KernelState['scheduling'] {
  if (pending !== undefined && pending.size > 0) return { ...scheduling, pendingInit: pending };
  const { pendingInit: _pendingInit, ...rest } = scheduling;
  return rest;
}

/** The codecs part of an MSE type string ('video/mp4; codecs="avc1.42c00d"' -> 'avc1.42c00d'). */
function bufferCodecString(type: string): string | null {
  const match = /codecs="?([^"]+)"?/.exec(type);
  return match?.[1] ?? null;
}

function reject(state: KernelState, command: Command['type'], reason: string): Reduction {
  return [state, [{ kind: 'emit', event: 'command:rejected', payload: { command, reason } }]];
}

/**
 * A manifest that will never yield a presentation. Every path lands here:
 * an adapter's parse failure (MANIFEST_FAILED), a fetch failure on the
 * manifest request, a `mimeType` no adapter accepts, and bytes no adapter
 * claims. One phase transition and one error shape, so an integrator
 * handles a single code per cause.
 */
function failManifest(
  state: KernelState,
  error: MatteboxError,
  extra: Readonly<Record<string, Serializable>> = {},
): Reduction {
  const phase = error.fatal ? 'error' : state.lifecycle.phase;
  return [
    { ...state, lifecycle: { phase } },
    [
      {
        kind: 'emit',
        event: 'error',
        payload: {
          category: error.category,
          code: error.code,
          fatal: error.fatal,
          recoverable: error.recoverable,
          ...extra,
        },
      },
    ],
  ];
}

/** The in-flight manifest request a SEGMENT_LOADED fact answers, or null. At most one is ever in flight. */
function manifestRequestFor(
  state: KernelState,
  msg: Extract<Fact, { type: 'SEGMENT_LOADED' }>,
): InflightRequest | null {
  if (msg.trackId !== 'manifest') return null;
  for (const request of state.scheduling.inflight.values()) {
    if (
      request.trackId === 'manifest' &&
      (msg.token === undefined || msg.token === request.token)
    ) {
      return request;
    }
  }
  return null;
}

function bumped(quality: KernelState['quality']): KernelState['quality'] {
  return { ...quality, version: quality.version + 1 };
}

/**
 * Forgets the last fetch decision. A pin or a seek legitimately makes the
 * scheduler repeat itself; only unprompted repetition means a stuck loop.
 */
function clearRepeat(scheduling: KernelState['scheduling']): KernelState['scheduling'] {
  if (scheduling.repeat === undefined) return scheduling;
  const { repeat: _repeat, ...rest } = scheduling;
  return rest;
}

function ewma(previous: number, sample: number, alpha: number): number {
  return previous === 0 ? sample : alpha * sample + (1 - alpha) * previous;
}

/** Merges one span into a sorted coverage list, coalescing overlaps. */
function mergeCoverage(
  coverage: readonly { readonly start: number; readonly end: number }[],
  added: { start: number; end: number },
): readonly { readonly start: number; readonly end: number }[] {
  const merged: Array<{ start: number; end: number }> = [];
  let pending = added;
  for (const range of coverage) {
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

/**
 * The spans `before` holds and `after` does not. Browsers round the ranges
 * they report, so a loss narrower than the gap tolerance is that rounding.
 */
function lostSpans(
  before: readonly { readonly start: number; readonly end: number }[],
  after: readonly { readonly start: number; readonly end: number }[],
): readonly { readonly start: number; readonly end: number }[] {
  const held = [...after].sort((a, b) => a.start - b.start);
  const lost: Array<{ start: number; end: number }> = [];
  for (const range of before) {
    let cursor = range.start;
    for (const kept of held) {
      if (kept.end <= cursor) continue;
      if (kept.start >= range.end) break;
      if (kept.start - cursor >= GAP_TOLERANCE) lost.push({ start: cursor, end: kept.start });
      cursor = kept.end;
    }
    if (range.end - cursor >= GAP_TOLERANCE) lost.push({ start: cursor, end: range.end });
  }
  return lost;
}

/**
 * `reported` without the gaps between the spans of `known` that are wider
 * than the gap tolerance. A browser merges two ranges of an I-frame track
 * that lie one frame length apart, and a frame there lasts its whole slot:
 * Firefox reports a slot that was never appended as buffered, and then
 * does not end a seek into it. What lies outside `known` on either side
 * stays, because media does not always land where its playlist says.
 */
function withoutUnreceived(
  known: TimeRangesSnapshot,
  reported: TimeRangesSnapshot,
): TimeRangesSnapshot {
  const spans = known.reduce<TimeRangesSnapshot>(mergeCoverage, []);
  let ranges = reported;
  for (let i = 1; i < spans.length; i += 1) {
    const start = (spans[i - 1] as TimeRange).end;
    const end = (spans[i] as TimeRange).start;
    if (end - start < GAP_TOLERANCE) continue;
    ranges = ranges.flatMap((range) =>
      range.start >= end || range.end <= start
        ? [range]
        : [
            { start: range.start, end: start },
            { start: end, end: range.end },
          ].filter((part) => part.end > part.start),
    );
  }
  return ranges;
}

/** The buffers without what they remember receiving: one buffer, or all of them. */
function forgetAppended(
  buffers: ReadonlyMap<SbId, BufferState>,
  only?: SbId,
): ReadonlyMap<SbId, BufferState> {
  const next = new Map(buffers);
  for (const [sbId, buffer] of buffers) {
    if (buffer.appended === undefined || (only !== undefined && sbId !== only)) continue;
    const { appended: _appended, ...rest } = buffer;
    next.set(sbId, rest);
  }
  return next;
}

/**
 * The buffers after the flushes among `effects`. A flush is an unbounded
 * remove, and it forgets every segment that ends past its start: the next
 * append there starts a new run, so a segment that left nothing the first
 * time can land whole the second time. Lost content cannot say this, a
 * segment that left nothing has none to lose. A bounded remove is eviction
 * and reports through its updateend.
 */
function forgetFlushed(
  buffers: ReadonlyMap<SbId, BufferState>,
  effects: readonly Effect[],
): ReadonlyMap<SbId, BufferState> {
  let next = buffers;
  for (const effect of effects) {
    if (effect.kind !== 'remove' || effect.end !== Number.POSITIVE_INFINITY) continue;
    const buffer = next.get(effect.sbId);
    if (buffer?.appended === undefined) continue;
    const appended = buffer.appended.filter((seg) => seg.end <= effect.start);
    if (appended.length === buffer.appended.length) continue;
    next = new Map(next).set(effect.sbId, { ...buffer, appended });
  }
  return next;
}

function findTrack(presentation: Presentation | null, trackId: string): Track | null {
  return findTrackSite(presentation, trackId)?.track ?? null;
}

/**
 * The first candidate whose segment list places a boundary around `time`.
 * A flush is planned on segment boundaries, and a rendition selected for
 * the first time may have no segments yet, its media playlist still on its
 * way: planned on it, the flush would start at the playhead itself and
 * leave a segment head under the seek. The rendition playing always has
 * its segments.
 */
function segmentedAt(
  candidates: readonly (Rendition | undefined)[],
  time: number,
  periodStart: number,
): Rendition | undefined {
  return candidates.find(
    (rendition) =>
      rendition !== undefined && segmentAtTime(rendition.segments, time, periodStart) !== null,
  );
}

/**
 * The offset an append of media bytes takes. The first media segment to
 * land in an epoch settles it for every buffer: its presentation start
 * minus the decode time the probe read from its bytes, or the manifest's
 * prediction when nothing read one. Later segments of the epoch, on any
 * buffer, apply the settled value, so audio and video keep the alignment
 * their shared media clock gives them: one offset per timeline, as
 * videojs-http-streaming takes it from its main loader. Playlist
 * discontinuities and period boundaries both land here.
 */
function placeAppend(
  timeline: KernelState['timeline'],
  matched: InflightRequest & { readonly sbId: SbId },
  mediaStart: number | undefined,
): { readonly timeline: KernelState['timeline']; readonly effects: Effect[] } {
  const effects: Effect[] = [];
  let reconciled = timeline.reconciled;
  let offset = matched.epoch === undefined ? undefined : reconciled.get(matched.epoch);
  if (
    offset === undefined &&
    matched.epoch !== undefined &&
    matched.seq >= 0 &&
    matched.segmentStart !== undefined
  ) {
    const settled =
      mediaStart !== undefined
        ? reconciledOffset(matched.segmentStart, mediaStart)
        : matched.timestampOffset;
    if (settled !== undefined) {
      offset = settled;
      reconciled = new Map(reconciled).set(matched.epoch, settled);
    }
  }
  if (offset === undefined) offset = matched.timestampOffset;
  let periodOffsets = timeline.periodOffsets;
  if (offset !== undefined && periodOffsets.get(matched.sbId) !== offset) {
    effects.push({ kind: 'setTimestampOffset', sbId: matched.sbId, offset });
    periodOffsets = new Map(periodOffsets).set(matched.sbId, offset);
  }
  if (periodOffsets === timeline.periodOffsets && reconciled === timeline.reconciled) {
    return { timeline, effects };
  }
  return { timeline: { ...timeline, periodOffsets, reconciled }, effects };
}

/**
 * Whether a completed request feeds the throughput estimate: only media of
 * the lead track (video where there is one, else audio). An audio segment
 * beside video, a text cue, or a playlist is a small transfer whose time
 * is latency, not bandwidth. So is an I-frame: counted, a scrub leaves an
 * estimate far below the link's rate, and playback resumes in a low
 * rendition.
 */
function samplesThroughput(state: KernelState, request: InflightRequest): boolean {
  const lead = state.tracks.active.get('video') ?? state.tracks.active.get('audio');
  if (lead === undefined) return request.renditionId === undefined;
  const track = findTrack(state.presentation, lead);
  return request.trackId === lead && (track === null || !isTrick(track));
}

/**
 * Seconds before the live edge that a jump to it lands. The edge often sits
 * exactly on a segment boundary, and the segment that starts there may not
 * start with a key frame; the scheduler then fetches the one before. A seek
 * to that one's exact end, with media arriving a piece at a time, makes
 * WebKit's GStreamer backend fail to decode (WebKitGTK and WPE); a target
 * inside it does not.
 */
const EDGE_INSET = 0.05;

function edgeStart(spanStart: number, edge: number): number {
  return Math.max(spanStart, edge - EDGE_INSET);
}

/**
 * Seconds past the start of a buffered range that a seek to it lands. A
 * browser reports the start rounded, so a seek to the reported value can
 * fall just before the media. The playback watcher in
 * videojs-http-streaming lands past the start for the same reason.
 */
const RANGE_INSET = 0.05;

/**
 * Where a pending seek has to move for the element to complete it, or null
 * when it can stay. The scheduler counts a range that starts within the gap
 * tolerance of the playhead as covering it, and fetches nothing before it.
 * A seek to just before a segment boundary therefore gets a buffer that
 * starts at the boundary, and the live start is such a seek. An element
 * completes a seek only with media at the target itself: Chrome waits
 * there, Firefox plays across. The seek moves to where every buffer has
 * media, because no fetch will fill what lies before.
 */
function seekIntoBuffered(buffers: KernelState['buffers'], time: number): number | null {
  let start = time;
  let end = Number.POSITIVE_INFINITY;
  for (const buffer of buffers.values()) {
    const range = buffer.ranges.find((r) => r.start <= time + GAP_TOLERANCE && r.end > time);
    // A buffer with nothing here yet: its segment is still on its way.
    if (range === undefined) return null;
    start = Math.max(start, range.start);
    end = Math.min(end, range.end);
  }
  // Every buffer holds the target: the element completes the seek itself.
  if (start <= time) return null;
  const to = start + RANGE_INSET;
  return to < end ? to : null;
}

/** Abort effects for every matching in-flight request, plus the state with them removed. */
function abortInflight(
  state: KernelState,
  trackId?: string,
): readonly [KernelState, readonly Effect[]] {
  const effects: Effect[] = [];
  const inflight = new Map(state.scheduling.inflight);
  for (const [token, request] of state.scheduling.inflight) {
    if (trackId !== undefined && request.trackId !== trackId) continue;
    effects.push({ kind: 'abort', token });
    inflight.delete(token);
  }
  if (effects.length === 0) return [state, []];
  return [{ ...state, scheduling: { ...state.scheduling, inflight } }, effects];
}

/**
 * Aborts the media requests a seek to `at` leaves behind. A track makes one
 * request at a time, so a request for another place holds back the segment
 * the seek waits for, and its bytes land where nothing plays. A request
 * stays when its segment is where the track fetches next from `at`: under
 * that position, or at the end of what is buffered from there. An init
 * segment stays: its rendition needs it at any position.
 */
function abortPassed(state: KernelState, at: number): readonly [KernelState, readonly Effect[]] {
  const effects: Effect[] = [];
  const inflight = new Map(state.scheduling.inflight);
  for (const [token, request] of state.scheduling.inflight) {
    const { segmentStart, segmentDuration } = request;
    if (segmentStart === undefined || segmentDuration === undefined) continue;
    const ranges =
      request.sbId !== undefined
        ? (state.buffers.get(request.sbId)?.ranges ?? [])
        : (state.cues.get(request.trackId) ?? []);
    const next = bufferedEndFrom(ranges, at, GAP_TOLERANCE);
    if (next + GAP_TOLERANCE >= segmentStart && next < segmentStart + segmentDuration) continue;
    effects.push({ kind: 'abort', token });
    inflight.delete(token);
  }
  if (effects.length === 0) return [state, []];
  return [{ ...state, scheduling: { ...state.scheduling, inflight } }, effects];
}

function reduceCommand(
  state: KernelState,
  msg: Command,
  cfg: KernelConfig,
  hooks: ReducerHooks,
): Reduction {
  switch (msg.type) {
    case 'ATTACH': {
      if (state.lifecycle.phase !== 'idle') {
        return reject(state, msg.type, 'already attached');
      }
      return [{ ...state, lifecycle: { phase: 'attaching' } }, []];
    }

    case 'DETACH': {
      // Idempotent and safe from any phase, including error.
      const [, aborts] = abortInflight(state);
      const fresh = initialState(cfg);
      forgetArbitration(hooks);
      // The throughput estimate stays, as on UNLOAD: it measures this
      // page's network, not the element. A player detaches between two
      // sources, and the next one starts where the network just was.
      const { throughputEwma, throughputFastEwma } = state.stats;
      return [{ ...fresh, stats: { ...fresh.stats, throughputEwma, throughputFastEwma } }, aborts];
    }

    case 'LOAD': {
      if (state.lifecycle.phase === 'idle') {
        return reject(state, msg.type, 'not attached');
      }
      if (state.lifecycle.phase !== 'attaching') {
        return reject(state, msg.type, 'already loaded');
      }
      // An explicit mimeType is authoritative: when no composed adapter
      // declares it, the load fails here, before any bytes move. An
      // integrator's source resolver relies on this being cheap.
      if (msg.mimeType !== undefined && hooks.manifestTypes !== undefined) {
        const mimeType = normalizeMimeType(msg.mimeType);
        if (!hooks.manifestTypes.has(mimeType)) {
          return failManifest(
            state,
            { category: 'manifest', code: 'MANIFEST_UNSUPPORTED', fatal: true, recoverable: false },
            { mimeType },
          );
        }
      }
      const tokenSeq = state.scheduling.tokenSeq + 1;
      const token = `t${tokenSeq}:manifest`;
      const inflight = new Map(state.scheduling.inflight);
      inflight.set(token, { token, trackId: 'manifest', seq: 0, url: msg.url });
      // A load after a preload starts from what the preload started from:
      // its first rendition is then the one whose segments were kept. A
      // stage's own constraint replaces the seeded one when it arrives.
      const seed = msg.seed;
      const seeded: KernelState =
        seed === undefined
          ? state
          : {
              ...state,
              stats: {
                ...state.stats,
                throughputEwma: seed.throughputEwma,
                throughputFastEwma: seed.throughputFastEwma,
              },
              quality: { ...state.quality, constraints: new Map(seed.constraints) },
            };
      // A start position is the playhead from now on, so the first fetches
      // are the segments there. The element seeks once the presentation is
      // known (loadPresentation, or the first live playlist).
      const start = msg.start;
      const placed: KernelState =
        start === undefined || !Number.isFinite(start)
          ? seeded
          : {
              ...seeded,
              playback: { ...seeded.playback, currentTime: Math.max(0, start), start },
            };
      return [
        {
          ...placed,
          lifecycle: { phase: 'loading' },
          scheduling: { ...state.scheduling, inflight, tokenSeq },
        },
        [{ kind: 'fetch', token, url: msg.url, timeout: cfg.manifestTimeoutMs }],
      ];
    }

    case 'UNLOAD': {
      const [, aborts] = abortInflight(state);
      const fresh = initialState(cfg);
      forgetArbitration(hooks);
      const phase = state.lifecycle.phase === 'idle' ? 'idle' : 'attaching';
      // The source goes, so do its cues: a native track keeps rendering
      // what it holds, and the next source must not start under the last
      // subtitle of the previous one.
      const clears: Effect[] = [...state.cues.keys()].map((trackId) => ({
        kind: 'clearCues',
        trackId,
        start: 0,
        end: Number.POSITIVE_INFINITY,
      }));
      // The buffers and the media sink go with the source: the next load
      // starts on a fresh sink, as the reset state assumes. Without this
      // the controller keeps the old buffers and absorbs the next load's
      // create requests as duplicates, so the reducer never learns of them
      // and refetches the init segment without end.
      const reset: Effect[] = phase === 'attaching' ? [{ kind: 'resetSource' }] : [];
      // The throughput estimate stays: it measures this page's network,
      // minutes old at most, so the next source starts at the quality the
      // network just carried instead of at the lowest. The server's own
      // estimate (CMSD) belongs to the server, and goes.
      const { throughputEwma, throughputFastEwma } = state.stats;
      return [
        {
          ...fresh,
          lifecycle: { phase },
          scheduling: { ...fresh.scheduling, tokenSeq: state.scheduling.tokenSeq },
          stats: { ...fresh.stats, throughputEwma, throughputFastEwma },
        },
        [...aborts, ...clears, ...reset],
      ];
    }

    case 'SUSPEND': {
      if (state.lifecycle.phase !== 'ready') {
        return reject(state, msg.type, 'not ready');
      }
      const [next, aborts] = abortInflight(state);
      // The live span goes stale the moment reloads stop. Forgetting it
      // gates scheduling until a live slice reports a fresh one on resume,
      // and lets that report count as the first, so a live presentation
      // rejoins at the edge the way a fresh load does.
      return [
        { ...next, lifecycle: { phase: 'suspended' }, live: null },
        [...aborts, { kind: 'emit', event: 'lifecycle:suspended', payload: {} }],
      ];
    }

    case 'RESUME': {
      if (state.lifecycle.phase !== 'suspended') {
        return reject(state, msg.type, 'not suspended');
      }
      // VOD refills from the playhead at once. Live waits: scheduling
      // declines a live presentation without a span, and the live slice
      // reloads its playlists on this same command to bring one.
      const [resumed, effects] = driveScheduling(
        { ...state, lifecycle: { phase: 'ready' } },
        hooks,
        cfg,
      );
      return [resumed, [{ kind: 'emit', event: 'lifecycle:resumed', payload: {} }, ...effects]];
    }

    case 'SEEK': {
      if (state.presentation === null) {
        return reject(state, msg.type, 'no source');
      }
      const [next, aborts] = abortInflight(state);
      // A live span bounds the seek: behind it nothing is available any
      // more, ahead of it nothing exists yet. The edge, not the span end,
      // is the far bound, so a seek to "now" lands where playback can start.
      const to =
        state.live === null
          ? msg.to
          : Math.min(Math.max(msg.to, state.live.span.start), state.live.edge);
      // The target is the position from now on: a command that follows in
      // the same turn (a track switch) plans around it, not around the time
      // the element last reported.
      return [
        {
          ...next,
          playback: { ...next.playback, currentTime: to, seeking: true },
          scheduling: clearRepeat(next.scheduling),
        },
        [...aborts, { kind: 'seekElement', to }],
      ];
    }

    case 'SEEK_TO_LIVE_EDGE': {
      if (state.presentation === null || !state.presentation.isLive) {
        return reject(state, msg.type, 'not live');
      }
      if (state.live === null) {
        return reject(state, msg.type, 'no live support loaded');
      }
      const [next, aborts] = abortInflight(state);
      return [
        { ...next, scheduling: clearRepeat(next.scheduling) },
        [...aborts, { kind: 'seekElement', to: edgeStart(state.live.span.start, state.live.edge) }],
      ];
    }

    case 'SELECT_TRACK': {
      const track = findTrack(state.presentation, msg.trackId);
      if (track === null) {
        return reject(state, msg.type, `unknown track: ${msg.trackId}`);
      }
      // A track the browser cannot decode would fail its buffer.
      if (isUndecodable(state, track)) {
        return reject(state, msg.type, `undecodable track: ${msg.trackId}`);
      }
      // An I-frame track that failed once on this source would fail again.
      if (isTrick(track) && state.tracks.trickFailed === true) {
        return reject(state, msg.type, `failed trick track: ${msg.trackId}`);
      }
      const previous = state.tracks.active.get(track.contentType);
      const active = new Map(state.tracks.active);
      active.set(track.contentType, track.id);
      const effects: Effect[] = [];
      let buffers = state.buffers;
      let inflight = state.scheduling.inflight;
      // A media track change mid-stream flushes the old track's buffer
      // ahead, the way a pin does: from the playhead's segment for a
      // viewer's choice, from a boundary ahead for a coupling that follows
      // a video switch, so the old track plays out and nothing runs dry
      // under the playhead. Clearing the whole buffer instead stalls
      // playback until the new track's first segment lands. The element is
      // not nudged for audio: a video decoder holds stale frames, an audio
      // one does not.
      const site = findTrackSite(state.presentation, track.id);
      const previousTrack = previous === undefined ? null : findTrack(state.presentation, previous);
      const flushRendition =
        site === null
          ? undefined
          : (segmentedAt(
              [...track.renditions, ...(previousTrack?.renditions ?? [])],
              state.playback.currentTime,
              site.period.start,
            ) ?? track.renditions[0]);
      if (
        previous !== undefined &&
        previous !== track.id &&
        (track.contentType === 'audio' || track.contentType === 'video') &&
        site !== null &&
        flushRendition !== undefined
      ) {
        const sbId = sbIdFor(track.contentType);
        const buffer = state.buffers.get(sbId);
        // Trick frames and normal frames never share the buffer: a switch
        // to or from an I-frame track clears all of it, behind the playhead
        // too, and restarts the decoder when the removal ends. A seek
        // emitted here would run first when the removal waits behind an
        // append, and that seek does not end on the new track's frames
        // (Chromium, Firefox).
        const trickSwitch =
          track.contentType === 'video' &&
          (isTrick(track) || (previousTrack !== null && isTrick(previousTrack)));
        if (buffer !== undefined) {
          if (trickSwitch) {
            effects.push({
              kind: 'remove',
              sbId,
              start: 0,
              end: Number.POSITIVE_INFINITY,
              restart: true,
            });
          } else {
            const plan = planPinApply({
              strategy: msg.apply ?? 'now',
              currentTime: state.playback.currentTime,
              ranges: buffer.ranges,
              sbId,
              trackId: track.id,
              inflightTokens: [],
              period: site.period,
              rendition: flushRendition,
              tokenSeq: state.scheduling.tokenSeq,
            });
            for (const effect of plan.effects) {
              if (effect.kind !== 'seekElement' || track.contentType === 'video') {
                effects.push(effect);
              }
            }
          }
          // Force an init re-fetch for the new track: its initFor no
          // longer matches, so scheduling fetches init before media.
          const next = new Map(state.buffers);
          const { initFor: _initFor, ...rest } = buffer;
          next.set(sbId, rest);
          buffers = next;
          // Drop the old track's in-flight fetches.
          const pruned = new Map(state.scheduling.inflight);
          for (const [token, request] of state.scheduling.inflight) {
            if (request.trackId === previous) {
              effects.push({ kind: 'abort', token });
              pruned.delete(token);
            }
          }
          inflight = pruned;
        }
      }
      if (previous !== track.id) {
        effects.push({
          kind: 'emit',
          event: 'tracks:selected',
          payload: { contentType: track.contentType, trackId: track.id },
        });
      }
      return [
        {
          ...state,
          tracks: behindTrick({ ...state.tracks, active }, track, previousTrack),
          buffers,
          scheduling: clearRepeat({ ...state.scheduling, inflight }),
          quality: bumped(state.quality),
        },
        effects,
      ];
    }

    case 'DESELECT_TRACK': {
      if (msg.contentType !== 'text' && msg.contentType !== 'metadata') {
        return reject(state, msg.type, 'video and audio always keep a selection');
      }
      const trackId = state.tracks.active.get(msg.contentType);
      if (trackId === undefined) return [state, []];
      const active = new Map(state.tracks.active);
      active.delete(msg.contentType);
      const cues = new Map(state.cues);
      cues.delete(trackId);
      const cueInits = new Map(state.cueInits);
      cueInits.delete(trackId);
      const [aborted, abortEffects] = abortInflight(state, trackId);
      return [
        {
          ...aborted,
          tracks: { ...state.tracks, active },
          cues,
          cueInits,
          quality: bumped(state.quality),
        },
        [
          ...abortEffects,
          { kind: 'clearCues', trackId, start: 0, end: Number.POSITIVE_INFINITY },
          {
            kind: 'emit',
            event: 'tracks:selected',
            payload: { contentType: msg.contentType, trackId: null },
          },
        ],
      ];
    }

    case 'PIN_RENDITION': {
      const site = findRendition(state.presentation, msg.renditionId);
      if (site === null) {
        return reject(state, msg.type, `unknown rendition: ${msg.renditionId}`);
      }
      const pinnedState: KernelState = {
        ...state,
        quality: bumped({ ...state.quality, pinned: site.rendition.id, active: site.rendition.id }),
      };
      // The same pin again may refetch, but it changes no choice to announce.
      const announced: Effect[] =
        state.quality.pinned === site.rendition.id
          ? []
          : [{ kind: 'emit', event: 'quality:pinned', payload: { pinned: site.rendition.id } }];
      // Apply planning needs a buffer to flush; text and metadata pins
      // change future fetches only.
      if (site.track.contentType !== 'video' && site.track.contentType !== 'audio') {
        return [pinnedState, announced];
      }
      const sbId = sbIdFor(site.track.contentType as MediaContentType);
      const inflightTokens: string[] = [];
      for (const request of state.scheduling.inflight.values()) {
        if (request.trackId === site.track.id) inflightTokens.push(request.token);
      }
      const active =
        state.quality.active === null
          ? null
          : findRendition(state.presentation, state.quality.active);
      const plan = planPinApply({
        strategy: msg.apply,
        currentTime: state.playback.currentTime,
        ranges: state.buffers.get(sbId)?.ranges ?? [],
        sbId,
        trackId: site.track.id,
        inflightTokens,
        period: site.period,
        rendition:
          segmentedAt(
            [site.rendition, active?.rendition],
            state.playback.currentTime,
            site.period.start,
          ) ?? site.rendition,
        tokenSeq: state.scheduling.tokenSeq,
      });
      const inflight = new Map(state.scheduling.inflight);
      for (const token of inflightTokens) inflight.delete(token);
      for (const request of plan.requests) inflight.set(request.token, request);
      return [
        {
          ...pinnedState,
          scheduling: clearRepeat({ ...state.scheduling, inflight, tokenSeq: plan.tokenSeq }),
        },
        [...plan.effects, ...announced],
      ];
    }

    case 'RELEASE_PIN': {
      return [
        { ...state, quality: bumped({ ...state.quality, pinned: null }) },
        state.quality.pinned === null
          ? []
          : [{ kind: 'emit', event: 'quality:pinned', payload: { pinned: null } }],
      ];
    }

    case 'CONSTRAIN': {
      const constraints = new Map(state.quality.constraints);
      constraints.set(msg.source, msg.constraint);
      // A changed allowed set means the last fetch decision is no longer
      // the same decision; reset the repeat breaker so recovery's exclusion
      // gets a chance to switch renditions before failures re-trip it.
      return [
        {
          ...state,
          quality: bumped({ ...state.quality, constraints }),
          scheduling: clearRepeat(state.scheduling),
        },
        [],
      ];
    }

    case 'RELEASE_CONSTRAINT': {
      if (!state.quality.constraints.has(msg.source)) return [state, []];
      const constraints = new Map(state.quality.constraints);
      constraints.delete(msg.source);
      return [
        {
          ...state,
          quality: bumped({ ...state.quality, constraints }),
          scheduling: clearRepeat(state.scheduling),
        },
        [],
      ];
    }

    case 'THROUGHPUT_HINT': {
      if (msg.bps !== null && (!Number.isFinite(msg.bps) || msg.bps <= 0)) {
        return reject(state, msg.type, 'invalid throughput');
      }
      const { serverThroughput: _old, ...stats } = state.stats;
      return [
        { ...state, stats: msg.bps === null ? stats : { ...stats, serverThroughput: msg.bps } },
        [],
      ];
    }

    case 'SET_BUFFER_GOAL': {
      if (!Number.isFinite(msg.seconds) || msg.seconds <= 0) {
        return reject(state, msg.type, 'invalid buffer goal');
      }
      return [{ ...state, scheduling: { ...state.scheduling, bufferGoal: msg.seconds } }, []];
    }

    case 'RESOLVE_RENDITION': {
      if (findRendition(state.presentation, msg.renditionId) === null) {
        return reject(state, msg.type, `unknown rendition: ${msg.renditionId}`);
      }
      if (state.tracks.resolve?.has(msg.renditionId)) return [state, []];
      const resolve = new Set(state.tracks.resolve ?? []).add(msg.renditionId);
      // The quality version moves so the adapters look at the selection again.
      return [
        { ...state, tracks: { ...state.tracks, resolve }, quality: bumped(state.quality) },
        [],
      ];
    }

    case 'ABORT_INFLIGHT': {
      return abortInflight(state, msg.trackId);
    }

    case 'ADD_TRACK': {
      if (state.presentation === null) {
        return reject(state, msg.type, 'no source');
      }
      if (findTrack(state.presentation, msg.track.id) !== null) {
        return reject(state, msg.type, `track exists: ${msg.track.id}`);
      }
      const added = [...(state.tracks.added ?? []), msg.track];
      const presentation = withAdded(state.presentation, added);
      const available = presentation.periods.flatMap((period) => period.tracks.map((t) => t.id));
      return [
        { ...state, presentation, tracks: { ...state.tracks, added, available } },
        [{ kind: 'emit', event: 'tracks:changed', payload: { available } }],
      ];
    }

    case 'SET_PROJECTION': {
      if (state.presentation === null) {
        return reject(state, msg.type, 'no source');
      }
      const site = findRendition(state.presentation, msg.renditionId);
      if (site === null) {
        return reject(state, msg.type, `unknown rendition: ${msg.renditionId}`);
      }
      if (site.rendition.projection !== undefined) {
        return reject(state, msg.type, `projection exists: ${msg.renditionId}`);
      }
      const projections = new Map(state.tracks.projections).set(msg.renditionId, msg.projection);
      const presentation = withStated(state.presentation, projections, undefined);
      return [
        { ...state, presentation, tracks: { ...state.tracks, projections } },
        [{ kind: 'emit', event: 'presentation:changed', payload: { id: presentation.id } }],
      ];
    }

    case 'SET_FRAME_PACKING': {
      if (state.presentation === null) {
        return reject(state, msg.type, 'no source');
      }
      const site = findRendition(state.presentation, msg.renditionId);
      if (site === null) {
        return reject(state, msg.type, `unknown rendition: ${msg.renditionId}`);
      }
      if (site.rendition.framePacking !== undefined) {
        return reject(state, msg.type, `frame packing exists: ${msg.renditionId}`);
      }
      const framePackings = new Map(state.tracks.framePackings).set(
        msg.renditionId,
        msg.framePacking,
      );
      const presentation = withStated(state.presentation, undefined, framePackings);
      return [
        { ...state, presentation, tracks: { ...state.tracks, framePackings } },
        [{ kind: 'emit', event: 'presentation:changed', payload: { id: presentation.id } }],
      ];
    }
  }
}

/**
 * Gives every rendition SET_PROJECTION or SET_FRAME_PACKING named what the
 * command stated, where the presentation states none. A playlist merge
 * hands the reducer the adapter's presentation, which knows nothing of them.
 */
function withStated(
  presentation: Presentation,
  projections: KernelState['tracks']['projections'],
  framePackings: KernelState['tracks']['framePackings'],
): Presentation {
  if (!projections?.size && !framePackings?.size) return presentation;
  return {
    ...presentation,
    periods: presentation.periods.map((period) => ({
      ...period,
      tracks: period.tracks.map((track) => ({
        ...track,
        renditions: track.renditions.map((rendition) => {
          const projection = rendition.projection ?? projections?.get(rendition.id);
          const framePacking = rendition.framePacking ?? framePackings?.get(rendition.id);
          if (projection === rendition.projection && framePacking === rendition.framePacking) {
            return rendition;
          }
          return {
            ...rendition,
            ...(projection === undefined ? {} : { projection }),
            ...(framePacking === undefined ? {} : { framePacking }),
          };
        }),
      })),
    })),
  };
}

/**
 * Joins the tracks ADD_TRACK added to every period that lacks them. A
 * playlist merge hands the reducer the adapter's presentation, which knows
 * nothing of them.
 */
function withAdded(presentation: Presentation, added: readonly Track[] | undefined): Presentation {
  if (added === undefined || added.length === 0) return presentation;
  return {
    ...presentation,
    periods: presentation.periods.map((period) => {
      const missing = added.filter((track) => !period.tracks.some((t) => t.id === track.id));
      return missing.length === 0 ? period : { ...period, tracks: [...period.tracks, ...missing] };
    }),
  };
}

/** The constraint source for renditions this browser cannot decode. */
const CODECS = 'codecs';

/** Whether the browser decodes none of a track's renditions, from the codec filter. */
export function isUndecodable(state: Readonly<KernelState>, track: Track): boolean {
  const excluded = state.quality.constraints.get(CODECS)?.excludeIds ?? [];
  return track.renditions.length > 0 && track.renditions.every((r) => excluded.includes(r.id));
}

/**
 * The renditions this browser cannot play: a declared codec it does not
 * decode, and a video variant whose audio group it cannot decode at all.
 * VHS drops these when the manifest loads; left in, ABR climbs onto one and
 * its buffer fails to open or to append. A rendition that declares no
 * codec counts as decodable.
 */
function undecodable(
  presentation: Presentation,
  decodable: (type: string) => boolean,
): Set<string> {
  const out = new Set<string>();
  for (const period of presentation.periods) {
    for (const track of period.tracks) {
      if (track.contentType !== 'video' && track.contentType !== 'audio') continue;
      for (const r of track.renditions) {
        if (r.codecs !== null && !decodable(typeString(r.mimeType, r.codecs))) out.add(r.id);
      }
    }
  }
  return withDeadGroups(presentation, out);
}

/**
 * Keeps the main video track behind an I-frame track. A scan or a scrub
 * switches to the I-frame track for a while; the quality API goes on
 * describing the track it replaced, so a quality menu does not empty.
 */
function behindTrick(
  tracks: KernelState['tracks'],
  track: Track,
  previous: Track | null,
): KernelState['tracks'] {
  if (track.contentType !== 'video') return tracks;
  const { behindTrick: _behind, ...rest } = tracks;
  if (!isTrick(track)) return rest;
  if (previous !== null && !isTrick(previous)) return { ...rest, behindTrick: previous.id };
  return tracks;
}

/**
 * A failure that would end playback while an I-frame track stands in for
 * the video track ends the I-frame track instead. `state` is the state
 * before the failing message and `failed` what its reduction emitted. The
 * element may be in its error state, which no buffer operation leaves, so
 * the media source is replaced: every buffer goes, the track behind the
 * I-frame track returns, and scheduling starts again at the playhead. The
 * error is reported as it was, except that it is not fatal and names the
 * I-frame track. Null when no track is left to return to: the failure
 * stays fatal.
 */
function leaveFailedTrick(
  state: KernelState,
  failed: readonly Effect[],
  hooks: ReducerHooks,
  cfg: KernelConfig,
): Reduction | null {
  const behind = state.tracks.behindTrick;
  const trick = state.tracks.active.get('video');
  const presentation = state.presentation;
  if (behind === undefined || presentation === null || findTrack(presentation, behind) === null) {
    return null;
  }
  const [stopped, aborts] = abortInflight(state);
  // The kernel's own position: WebKit's element reads its duration once the
  // media source ended with a decode error.
  const to = state.playback.currentTime;
  const active = new Map(state.tracks.active).set('video', behind);
  const { behindTrick: _behind, ...tracks } = state.tracks;
  const rebuilt: KernelState = {
    ...stopped,
    lifecycle: { phase: state.lifecycle.phase === 'ended' ? 'ready' : state.lifecycle.phase },
    buffers: new Map(),
    bufferErrors: new Map(),
    // A new SourceBuffer starts at offset zero; the settled epochs stay.
    timeline: { ...state.timeline, periodOffsets: new Map() },
    scheduling: clearRepeat(withPendingInit(stopped.scheduling, undefined)),
    tracks: { ...tracks, active, trickFailed: true },
    quality: { ...bumped(state.quality), appendLog: [] },
    playback: { ...state.playback, currentTime: to, seeking: false },
  };
  const effects: Effect[] = [...aborts];
  for (const effect of failed) {
    if (effect.kind !== 'emit') continue;
    effects.push(
      effect.event === 'error'
        ? {
            ...effect,
            payload: {
              ...(effect.payload as { readonly [key: string]: Serializable }),
              fatal: false,
              recoverable: true,
              trackId: trick,
            },
          }
        : effect,
    );
  }
  effects.push({ kind: 'resetSource' });
  // The new media source knows nothing of the presentation's length.
  if (!presentation.isLive && presentation.duration !== undefined) {
    effects.push({ kind: 'setDuration', seconds: presentation.duration });
  } else if (state.live !== null) {
    if (presentation.duration === undefined) {
      effects.push({ kind: 'setDuration', seconds: Number.POSITIVE_INFINITY });
    }
    effects.push({
      kind: 'setLiveSeekableRange',
      start: state.live.span.start,
      end: state.live.span.end,
    });
  }
  effects.push(
    { kind: 'seekElement', to },
    { kind: 'emit', event: 'tracks:selected', payload: { contentType: 'video', trackId: behind } },
  );
  const [driven, driveEffects] = driveScheduling(rebuilt, hooks, cfg);
  return [driven, [...effects, ...driveEffects]];
}

/**
 * A presentation replaces the one held: a manifest landed, or a playlist
 * merged into it. Activates default tracks and reports what changed.
 */
function loadPresentation(
  state: KernelState,
  merged: Presentation,
  undecodableIds: ReadonlySet<string> = new Set(),
): Reduction {
  const presentation = withStated(
    withAdded(merged, state.tracks.added),
    state.tracks.projections,
    state.tracks.framePackings,
  );
  const available: string[] = [];
  for (const period of presentation.periods) {
    for (const track of period.tracks) available.push(track.id);
  }
  const inflight = new Map(state.scheduling.inflight);
  for (const [token, request] of inflight) {
    if (request.trackId === 'manifest') inflight.delete(token);
  }
  const phase = state.lifecycle.phase === 'loading' ? 'ready' : state.lifecycle.phase;
  // Default activation: the first video and audio track the browser can
  // decode, so a manifest alone yields a playable composition without a
  // SELECT_TRACK. For video, the main picture goes first: a sign-language
  // or alternate version plays only when it is the one version there is.
  const active = new Map(state.tracks.active);
  for (const mainOnly of [true, false]) {
    for (const period of presentation.periods) {
      for (const track of period.tracks) {
        if (
          (track.contentType === 'video' || track.contentType === 'audio') &&
          !isTrick(track) &&
          !active.has(track.contentType) &&
          !(mainOnly && track.contentType === 'video' && !isMainPicture(track)) &&
          track.renditions.some((r) => !undecodableIds.has(r.id))
        ) {
          active.set(track.contentType, track.id);
        }
      }
    }
  }
  const loaded: KernelState = {
    ...state,
    lifecycle: { phase },
    presentation,
    scheduling: { ...state.scheduling, inflight },
    tracks: { ...state.tracks, active, available },
    quality: bumped(state.quality),
  };
  // Every playlist merge lands here too; the track list only changed if
  // the ids did.
  const sameTracks =
    available.length === state.tracks.available.length &&
    available.every((id, index) => id === state.tracks.available[index]);
  const manifestEffects: Effect[] = sameTracks
    ? []
    : [{ kind: 'emit', event: 'tracks:changed', payload: { available } }];
  // A merged media playlist can bring what only it carries, such as date
  // ranges: a stage that reads the presentation reads it again here.
  manifestEffects.push({
    kind: 'emit',
    event: 'presentation:changed',
    payload: { id: presentation.id },
  });
  // The manifest DRM route: emit every track's protection schemes so
  // eme-core (if loaded) can open sessions. Serializable init data
  // rides the event; nothing DRM-specific enters the reducer.
  const schemes = presentation.periods.flatMap((period) =>
    period.tracks.flatMap((track) => track.protection?.schemes ?? []),
  );
  if (schemes.length > 0) {
    manifestEffects.push({
      kind: 'emit',
      event: 'presentation:protection',
      payload: schemes as unknown as import('../types/messages.js').Serializable,
    });
  }
  if (!presentation.isLive && presentation.duration !== undefined) {
    manifestEffects.push({ kind: 'setDuration', seconds: presentation.duration });
  }
  // On demand, the start position is known now: the element seeks there,
  // within the duration. Live waits for its first playlist.
  const start = loaded.playback.start;
  if (start !== undefined && !presentation.isLive) {
    const to = Math.max(0, Math.min(start, presentation.duration ?? start));
    const { start: _, ...rest } = loaded.playback;
    manifestEffects.push({ kind: 'seekElement', to });
    return [{ ...loaded, playback: { ...rest, currentTime: to } }, manifestEffects];
  }
  return [loaded, manifestEffects];
}

function reduceFact(
  state: KernelState,
  msg: Fact,
  cfg: KernelConfig,
  hooks: ReducerHooks,
): Reduction {
  switch (msg.type) {
    case 'ELEMENT_ATTACHED':
    case 'MEDIASOURCE_OPEN':
    case 'MEDIASOURCE_CLOSED':
      // Lifecycle detail owned by the mse module. Absorbed for the trace.
      return [state, []];

    case 'MANIFEST_LOADED': {
      if (hooks.decodable === undefined) return loadPresentation(state, msg.presentation);
      const excluded = undecodable(msg.presentation, hooks.decodable);
      // A trick track cannot stand in for the stream: it is never selected.
      const tracks = msg.presentation.periods
        .flatMap((period) => period.tracks)
        .filter((track) => !isTrick(track));
      const lead = (['video', 'audio'] as const).find((c) =>
        tracks.some((t) => t.contentType === c),
      );
      // Nothing to play: say so now, not after a buffer fails to open.
      if (
        lead !== undefined &&
        !tracks.some((t) => t.contentType === lead && t.renditions.some((r) => !excluded.has(r.id)))
      ) {
        const codecs = new Set(tracks.flatMap((t) => t.renditions.map((r) => r.codecs ?? '')));
        codecs.delete('');
        return failManifest(
          state,
          { category: 'media', code: 'MEDIA_CODEC_UNSUPPORTED', fatal: true, recoverable: false },
          { codecs: [...codecs] },
        );
      }
      const constraints = new Map(state.quality.constraints);
      if (excluded.size > 0) constraints.set(CODECS, { excludeIds: [...excluded] });
      else constraints.delete(CODECS);
      return loadPresentation(
        { ...state, quality: { ...state.quality, constraints } },
        msg.presentation,
        excluded,
      );
    }

    case 'MANIFEST_FAILED':
      return failManifest(state, msg.error);

    case 'PLAYLIST_REFRESHED': {
      // Merged into the presentation held now, not a snapshot an adapter
      // took earlier: another rendition may have merged in between.
      const merged = state.presentation === null ? null : applyRefresh(state.presentation, msg);
      if (merged === null) return [state, []];
      return loadPresentation(state, merged);
    }

    case 'MEDIA_ERROR': {
      // The element gave up. An engine that already failed keeps its error.
      if (state.lifecycle.phase === 'error') return [state, []];
      const [stopped, aborts] = abortInflight(state);
      const [failed, report] = failManifest(
        stopped,
        { ...msg.error, fatal: true },
        // The facade builds this context from the element's strings.
        { context: msg.error.context as { readonly [key: string]: Serializable } },
      );
      return [failed, [...aborts, ...report]];
    }

    case 'SEGMENT_CHUNK': {
      // Chunks append in order as they arrive. The segment's bookkeeping
      // waits for its SEGMENT_LOADED, which also drops a segment whose
      // rendition lost the buffer's init meanwhile.
      const matched = state.scheduling.inflight.get(msg.token);
      if (matched?.sbId === undefined) return [state, []];
      const buffer = state.buffers.get(matched.sbId);
      if (buffer === undefined || buffer.initFor !== matched.renditionId) return [state, []];
      const placed = placeAppend(
        state.timeline,
        { ...matched, sbId: matched.sbId },
        msg.mediaStart,
      );
      const buffers = new Map(state.buffers).set(matched.sbId, {
        ...buffer,
        pendingAppends: buffer.pendingAppends + 1,
      });
      return [
        { ...state, buffers, timeline: placed.timeline },
        [...placed.effects, { kind: 'append', sbId: matched.sbId, data: msg.bytes }],
      ];
    }

    case 'SEGMENT_LOADED': {
      let matched: InflightRequest | null = null;
      if (msg.token !== undefined) {
        // The token names one request. Track and sequence alone would also
        // match the refetch that replaced an aborted request.
        matched = state.scheduling.inflight.get(msg.token) ?? null;
      } else {
        for (const request of state.scheduling.inflight.values()) {
          if (request.trackId === msg.trackId && request.seq === msg.seq) {
            matched = request;
            break;
          }
        }
      }
      if (matched === null) {
        // Late arrival for an aborted or superseded request. The bytes
        // already crossed the network; absorb and drop them.
        return [state, []];
      }
      const inflight = new Map(state.scheduling.inflight);
      inflight.delete(matched.token);
      // The throughput estimate follows the lead track: a 96 KB audio
      // segment beside a 2 MB video segment measures latency, not the link,
      // and would drag the estimate down to a fraction of what video sees.
      // The transport says which part of the response measures the link
      // when not all of it does: a preload hint or a chunked segment.
      const sample = msg.transfer ?? { bytes: msg.size, ms: msg.rtt };
      const sampleBps =
        sample.ms > 0 && sample.bytes >= cfg.ewmaMinSampleBytes && samplesThroughput(state, matched)
          ? (sample.bytes * 8000) / sample.ms
          : null;
      const stats =
        sampleBps === null
          ? state.stats
          : {
              throughputEwma: ewma(state.stats.throughputEwma, sampleBps, cfg.ewmaAlpha),
              throughputFastEwma: ewma(
                state.stats.throughputFastEwma,
                sampleBps,
                cfg.ewmaFastAlpha,
              ),
            };
      let buffers = state.buffers;
      let pendingInit = state.scheduling.pendingInit;
      let timeline = state.timeline;
      let quality = state.quality;
      let cues = state.cues;
      let cueInits = state.cueInits;
      const effects: Effect[] = [];
      // No SourceBuffer destination: a cue track's segment routes to its
      // sink through the deliver effect. Coverage merges here, from the
      // request's own timing, so a parse failure still counts as covered
      // and the scheduler never refetch-loops a bad segment.
      const cueTrack =
        matched.sbId === undefined ? findTrack(state.presentation, matched.trackId) : null;
      if (
        cueTrack !== null &&
        (cueTrack.contentType === 'text' || cueTrack.contentType === 'metadata') &&
        matched.seq < 0 &&
        matched.renditionId !== undefined
      ) {
        // A cue track's init (stpp, wvtt) goes to its parser like a segment,
        // so the parser learns the track's timescale.
        cueInits = new Map(cueInits).set(matched.trackId, matched.renditionId);
        effects.push({
          kind: 'deliver',
          trackId: matched.trackId,
          contentType: cueTrack.contentType,
          data: msg.bytes,
          meta: {
            trackId: matched.trackId,
            renditionId: matched.renditionId,
            contentType: cueTrack.contentType,
            seq: matched.seq,
            start: 0,
            duration: 0,
            isInit: true,
            format: cueFormat(
              cueTrack.mimeType,
              cueTrack.renditions.find((r) => r.id === matched.renditionId)?.codecs,
            ),
          },
        });
      }
      if (
        cueTrack !== null &&
        (cueTrack.contentType === 'text' || cueTrack.contentType === 'metadata') &&
        matched.segmentStart !== undefined
      ) {
        const span = {
          start: matched.segmentStart,
          end: matched.segmentStart + (matched.segmentDuration ?? 0),
        };
        const next = new Map(cues);
        next.set(matched.trackId, mergeCoverage(cues.get(matched.trackId) ?? [], span));
        cues = next;
        effects.push({
          kind: 'deliver',
          trackId: matched.trackId,
          contentType: cueTrack.contentType,
          data: msg.bytes,
          meta: {
            trackId: matched.trackId,
            renditionId: matched.renditionId ?? '',
            contentType: cueTrack.contentType,
            seq: matched.seq,
            start: matched.segmentStart,
            duration: matched.segmentDuration ?? 0,
            isInit: matched.seq < 0,
            // The sink routes the bytes to the parser of this format.
            format: cueFormat(
              cueTrack.mimeType,
              cueTrack.renditions.find((r) => r.id === matched.renditionId)?.codecs,
            ),
          },
        });
      }
      if (matched.sbId !== undefined) {
        // seq below zero is the init-segment convention: mark the buffer
        // initialized for this rendition so media scheduling can proceed.
        if (matched.seq < 0 && matched.renditionId !== undefined) {
          const buffer = state.buffers.get(matched.sbId);
          if (buffer !== undefined) {
            // A switch that changes the codec family needs a changeType
            // before the new init, or the append fails. In-family profile
            // changes append the new init bare: browsers accept those in
            // practice, and forcing changeType there breaks WebKit. The
            // reducer emits the mechanism; codec-switch's policy governed
            // whether abr proposed the switch at all.
            // A rendition that declares no codecs (a bare media playlist)
            // cannot name a family change. The buffer keeps the type it was
            // opened with, which codec-probe may have read from the init;
            // a changeType back to the bare type fails in Chrome and WebKit.
            const targetSite = findRendition(state.presentation, matched.renditionId);
            const declared = targetSite?.rendition.codecs ?? null;
            const targetCodecs =
              targetSite === null || declared === null
                ? buffer.codecs
                : typeString(targetSite.rendition.mimeType, declared);
            const familyChanged =
              declared !== null &&
              codecFamily(declared) !== codecFamily(bufferCodecString(buffer.codecs));
            const nextBuffers = new Map(state.buffers);
            if (targetCodecs !== buffer.codecs && familyChanged) {
              effects.push({ kind: 'changeType', sbId: matched.sbId, codecs: targetCodecs });
            }
            nextBuffers.set(matched.sbId, {
              ...buffer,
              initFor: matched.renditionId,
              codecs: targetCodecs,
            });
            buffers = nextBuffers;
            pendingInit = withoutPendingInit(pendingInit, matched.sbId);
          } else {
            // The bytes beat the SOURCEBUFFER_CREATED fact: after a reload
            // the media source has to reopen before the buffer exists. The
            // controller holds the append until it does, so the init is
            // recorded here and adopted on creation instead of refetched.
            pendingInit = new Map(pendingInit ?? []).set(matched.sbId, matched.renditionId);
          }
        }
        // A media segment decodes only under its own rendition's init
        // segment. A constraint or pin can move the buffer to another
        // rendition while this request was in flight, and its bytes would
        // then meet the wrong parameter sets: a hardware decoder rejects
        // them as malformed. Drop them; scheduling below refetches the
        // span from the rendition the buffer is set up for.
        const initFor = buffers.get(matched.sbId)?.initFor;
        if (
          matched.seq >= 0 &&
          matched.renditionId !== undefined &&
          initFor !== undefined &&
          initFor !== matched.renditionId
        ) {
          const next: KernelState = {
            ...state,
            scheduling: withPendingInit({ ...state.scheduling, inflight }, pendingInit),
            stats,
            buffers,
            cues,
          };
          // SEGMENT_LOADED drives scheduling on the way out, so the span is
          // refetched from the rendition the buffer holds the init for.
          return [
            next,
            [
              ...effects,
              {
                kind: 'emit',
                event: 'quality:stale-segment',
                payload: { renditionId: matched.renditionId, seq: matched.seq, initFor },
              },
            ],
          ];
        }
        const placed = placeAppend(
          state.timeline,
          { ...matched, sbId: matched.sbId },
          msg.mediaStart,
        );
        effects.push(...placed.effects);
        timeline = placed.timeline;
        // The chunks of a streamed segment were appended as they came; an
        // empty rest needs no append, and counts none: the scheduler waits
        // for every counted append to end.
        const appends = msg.bytes.byteLength > 0 || matched.chunked !== true;
        const landed = findTrack(state.presentation, matched.trackId);
        const iframe = matched.seq >= 0 && landed !== null && isTrick(landed);
        // Firefox files a frame that starts up to two frame lengths after
        // the frame appended last right behind that one, ahead of a frame
        // the buffer holds between the two, and a seek to the new frame
        // never ends. A scrub that goes back one slot and then forward two
        // appends in that order, so each I-frame segment starts a coded
        // frame group. The rest of a chunked segment continues its head.
        const group = iframe && matched.chunked !== true;
        if (appends) {
          effects.push({
            kind: 'append',
            sbId: matched.sbId,
            data: msg.bytes,
            ...(group ? { group } : {}),
          });
        }
        const buffer = buffers.get(matched.sbId);
        if (buffer !== undefined) {
          const nextBuffers = new Map(buffers);
          // What the buffer receives, so the scheduler never asks for it
          // twice. Media only, and with the span it lands at, so a removal
          // there can forget it.
          let appended = buffer.appended;
          let landing = buffer.landing;
          const { renditionId, seq, segmentStart } = matched;
          if (seq >= 0 && renditionId !== undefined && segmentStart !== undefined) {
            const entry: AppendedSegment = {
              renditionId,
              seq,
              start: segmentStart,
              end: segmentStart + (matched.segmentDuration ?? 0),
            };
            appended = [
              ...(appended ?? [])
                .filter((seg) => seg.seq !== seq || seg.renditionId !== renditionId)
                .slice(1 - APPENDED_MEMORY),
              entry,
            ];
            // Where an I-frame is about to land, so the ranges the buffer
            // reports next gain media there and nowhere else.
            if (appends && iframe) {
              landing = [...(landing ?? []), { start: entry.start, end: entry.end }];
            }
          }
          nextBuffers.set(matched.sbId, {
            ...buffer,
            pendingAppends: buffer.pendingAppends + (appends ? 1 : 0),
            ...(appended !== undefined ? { appended } : {}),
            ...(landing !== undefined ? { landing } : {}),
          });
          buffers = nextBuffers;
        }
        if (
          matched.sbId === sbIdFor('video') &&
          matched.renditionId !== undefined &&
          matched.segmentStart !== undefined
        ) {
          // The append log behind quality.playing: which video rendition
          // occupies which span of the buffer. Video only: an audio append
          // carries its track id here, and logging it would answer
          // `playing` with an id no video rendition has. Pruned behind the
          // eviction watermark, so its size is bounded by the buffered span
          // over the segment duration.
          const watermark = state.playback.currentTime - cfg.backBufferSeconds;
          const appendLog = [
            ...state.quality.appendLog.filter(([range]) => range.end > watermark),
            [
              {
                start: matched.segmentStart,
                end: matched.segmentStart + (matched.segmentDuration ?? 0),
              },
              matched.renditionId,
            ] as const,
          ];
          quality = { ...quality, appendLog };
        }
      }
      return [
        {
          ...state,
          buffers,
          timeline,
          quality,
          cues,
          cueInits,
          scheduling: withPendingInit({ ...state.scheduling, inflight }, pendingInit),
          stats,
        },
        effects,
      ];
    }

    case 'SEGMENT_FAILED': {
      const inflight = new Map(state.scheduling.inflight);
      for (const [token, request] of inflight) {
        if (request.trackId === msg.trackId && request.seq === msg.seq) inflight.delete(token);
      }
      // A server may drop a preload hint it announced (RFC 8216bis
      // §4.4.5.3). The next playlist lists the part, or not, and drives
      // scheduling again; there is nothing to report or recover.
      if (msg.preload === true) {
        return [{ ...state, scheduling: { ...state.scheduling, inflight } }, []];
      }
      // The manifest request has no rendition to exclude and no segment to
      // skip: the transport already retried per policy, so its failure is
      // the load's failure. Without this the engine sat in `loading` with
      // a non-fatal error and a retry tick that had nothing to schedule.
      if (msg.trackId === 'manifest') {
        const contentType = msg.error.context?.contentType;
        return failManifest(
          { ...state, scheduling: { ...state.scheduling, inflight } },
          { ...msg.error, fatal: true, recoverable: false },
          {
            status: msg.status ?? null,
            ...(typeof contentType === 'string' ? { contentType } : {}),
          },
        );
      }
      // An I-frame track is an accessory: when one of its ranges or its
      // playlist fails after the transport's retries, the track behind it
      // returns. Retrying would hold a scrub on a frame that never comes.
      const behind = state.tracks.behindTrick;
      const failedSite =
        msg.renditionId === undefined ? null : findRendition(state.presentation, msg.renditionId);
      if (behind !== undefined && failedSite !== null && isTrick(failedSite.track)) {
        const [left, leftEffects] = reduceCommand(
          { ...state, scheduling: { ...state.scheduling, inflight } },
          { type: 'SELECT_TRACK', trackId: behind, apply: 'now' },
          cfg,
          hooks,
        );
        if (left.tracks.active.get('video') === behind) {
          return [
            { ...left, tracks: { ...left.tracks, trickFailed: true } },
            [
              {
                kind: 'emit',
                event: 'error',
                payload: {
                  category: msg.error.category,
                  code: msg.error.code,
                  fatal: false,
                  recoverable: true,
                  trackId: failedSite.track.id,
                  seq: msg.seq,
                  status: msg.status ?? null,
                },
              },
              ...leftEffects,
              // Nothing else drives a paused element with an empty buffer.
              tickAfter('kernel:retry', 0),
            ],
          ];
        }
      }
      // A cue pipeline degrades, never kills playback: subtitles stop,
      // video continues. The span counts as covered so the scheduler moves
      // on instead of hammering the same missing segment.
      const failedTrack = findTrack(state.presentation, msg.trackId);
      const isCueTrack =
        failedTrack !== null &&
        (failedTrack.contentType === 'text' || failedTrack.contentType === 'metadata');
      let cues = state.cues;
      let cueInits = state.cueInits;
      if (isCueTrack) {
        const request = [...state.scheduling.inflight.values()].find(
          (r) => r.trackId === msg.trackId && r.seq === msg.seq,
        );
        if (msg.seq < 0 && request?.renditionId !== undefined) {
          cueInits = new Map(cueInits).set(msg.trackId, request.renditionId);
        }
        if (request?.segmentStart !== undefined) {
          const next = new Map(cues);
          next.set(
            msg.trackId,
            mergeCoverage(cues.get(msg.trackId) ?? [], {
              start: request.segmentStart,
              end: request.segmentStart + (request.segmentDuration ?? 0),
            }),
          );
          cues = next;
        }
      }
      const failEffects: Effect[] = [
        {
          kind: 'emit',
          event: 'error',
          payload: {
            category: msg.error.category,
            code: msg.error.code,
            fatal: isCueTrack ? false : msg.error.fatal,
            recoverable: msg.error.recoverable,
            trackId: msg.trackId,
            seq: msg.seq,
            status: msg.status ?? null,
          },
        },
      ];
      // A failed media fetch must re-drive, but not synchronously: a 404
      // resolves as a microtask, and an immediate re-fetch of the same dead
      // segment would flood the loop before a recovery stage's macrotask
      // commands could intervene. A short backoff schedules the re-drive,
      // giving exclusion and skip time to change the decision. Without
      // recovery, the same segment retries until the breaker ends it.
      if (!isCueTrack) {
        failEffects.push(tickAfter('kernel:retry', cfg.baseRetryDelayMs));
      }
      return [
        { ...state, cues, cueInits, scheduling: { ...state.scheduling, inflight } },
        failEffects,
      ];
    }

    case 'SOURCEBUFFER_CREATED': {
      const buffers = new Map(state.buffers);
      // An init that arrived before the buffer existed is held by the
      // controller and appended on creation, so the buffer opens already
      // initialized for that rendition.
      const held = state.scheduling.pendingInit?.get(msg.sbId);
      buffers.set(msg.sbId, {
        codecs: msg.codecs,
        ranges: [],
        pendingAppends: 0,
        ...(held !== undefined ? { initFor: held } : {}),
      });
      const scheduling = withPendingInit(
        state.scheduling,
        withoutPendingInit(state.scheduling.pendingInit, msg.sbId),
      );
      return [{ ...state, buffers, scheduling }, []];
    }

    case 'SOURCEBUFFER_UPDATEEND': {
      const buffer = state.buffers.get(msg.sbId);
      if (buffer === undefined) {
        // The buffer was removed by a concurrent detach. Absorb and ignore.
        return [state, []];
      }
      // Content the buffer lost takes the memory of its segments with it.
      // Every removal reports here: a switch's flush, the evictor dropping
      // forward buffer under quota, the browser's own eviction during an
      // append. Those segments are gone and a fetch restores them, where a
      // segment that never left a usable range stays remembered.
      let appended = buffer.appended;
      if (appended !== undefined && msg.ranges !== undefined) {
        const lost = lostSpans(buffer.ranges, msg.ranges);
        if (lost.length > 0) {
          appended = appended.filter(
            (seg) => !lost.some((span) => span.start <= seg.end && span.end >= seg.start),
          );
        }
      }
      // While an I-frame track shows, the ranges gain media only where a
      // segment landed: a slot the browser reports and no append filled
      // stays a gap, and a seek into it fetches its segment.
      const shown = findTrack(state.presentation, state.tracks.active.get('video') ?? '');
      const { landing, ...held } = buffer;
      const ranges =
        msg.ranges !== undefined &&
        msg.sbId === sbIdFor('video') &&
        shown !== null &&
        isTrick(shown)
          ? withoutUnreceived([...buffer.ranges, ...(landing ?? [])], msg.ranges)
          : msg.ranges;
      const pendingAppends = Math.max(0, buffer.pendingAppends - 1);
      const buffers = new Map(state.buffers);
      buffers.set(msg.sbId, {
        ...held,
        ...(ranges !== undefined ? { ranges } : {}),
        ...(appended !== undefined ? { appended } : {}),
        // With no append in flight every span has landed.
        ...(landing !== undefined && pendingAppends > 0 ? { landing } : {}),
        pendingAppends,
      });
      // A successful append proves the buffer works: the breaker resets.
      let bufferErrors = state.bufferErrors;
      if (bufferErrors.has(msg.sbId)) {
        bufferErrors = new Map(bufferErrors);
        (bufferErrors as Map<string, number>).delete(msg.sbId);
      }
      const updated: KernelState = { ...state, buffers, bufferErrors };
      // A seek that waits just before what the buffers hold moves into it
      // now. The playback watchdog reports such a seek too, but only after
      // a second, and recovery acts on its second report: two seconds
      // before the first frame of a live stream.
      if (state.lifecycle.phase === 'ready' && state.playback.seeking) {
        const to = seekIntoBuffered(buffers, state.playback.currentTime);
        if (to !== null) {
          // The target is the position from now on, so the appends that
          // follow in the same turn do not move the seek again.
          const moved: KernelState = {
            ...updated,
            playback: { ...updated.playback, currentTime: to },
          };
          const [scheduled, effects] = driveScheduling(moved, hooks, cfg);
          return [scheduled, [{ kind: 'seekElement', to }, ...effects]];
        }
      }
      // An append completing is the natural moment to decide the next fetch,
      // so the buffer keeps filling toward the goal without waiting for the
      // next time update.
      return driveScheduling(updated, hooks, cfg);
    }

    case 'SOURCEBUFFER_ERROR': {
      // The circuit breaker: repeated failures on one buffer can never make
      // progress, and every failure loops back into a refetch of the same
      // segment. At the limit the failure turns fatal and the loop dies.
      const count = (state.bufferErrors.get(msg.sbId) ?? 0) + 1;
      const bufferErrors = new Map(state.bufferErrors);
      bufferErrors.set(msg.sbId, count);
      // The buffer never opened, so nothing holds its init any more: the
      // next decision fetches it again.
      const scheduling = withPendingInit(
        state.scheduling,
        withoutPendingInit(state.scheduling.pendingInit, msg.sbId),
      );
      // The buffer did not keep what it was handed, or never got it: a
      // failed append, or a transform that threw before the append. The
      // parser also starts over (MSE append error algorithm, reset parser
      // state), so what the buffer received before says nothing about the
      // next append. The failed segment is fetched again, and the breaker
      // above counts it.
      let buffers = forgetAppended(state.buffers, msg.sbId);
      // A refused append ends the media source with a decode error (W3C
      // Media Source Extensions, append error algorithm), and the element's
      // own error follows. While an I-frame track shows, the first refusal
      // ends that track. A scrub that ended before the element's error
      // arrived would leave that error to the normal stream, where it is
      // fatal.
      const trickAppend =
        state.tracks.behindTrick !== undefined &&
        msg.sbId === sbIdFor('video') &&
        msg.error.code === 'MEDIA_APPEND_FAILED';
      const fatal = msg.error.fatal || count >= cfg.bufferErrorLimit || trickAppend;
      const phase = fatal ? 'error' : state.lifecycle.phase;
      // A transform that threw never reached the buffer, so no updateend
      // reports for that append: this fact does. Without it the track waits
      // on the append and never schedules again. A parser error is followed
      // by its updateend (MSE append error algorithm), which reports.
      const neverAppended = msg.error.code === 'MEDIA_CONTAINER_INVALID';
      const waiting = buffers.get(msg.sbId);
      if (neverAppended && waiting !== undefined && waiting.pendingAppends > 0) {
        buffers = new Map(buffers).set(msg.sbId, {
          ...waiting,
          pendingAppends: waiting.pendingAppends - 1,
        });
      }
      const effects: Effect[] = [
        {
          kind: 'emit',
          event: 'error',
          payload: {
            category: msg.error.category,
            code: msg.error.code,
            fatal,
            recoverable: msg.error.recoverable,
            sbId: msg.sbId,
            ...(fatal && !msg.error.fatal && !trickAppend ? { consecutiveFailures: count } : {}),
            // What the buffer layer knew: the failed operation, and for an
            // append the declared and probed types when they differ.
            ...(msg.error.context !== undefined
              ? { context: msg.error.context as Serializable }
              : {}),
          },
        },
      ];
      if (neverAppended && !fatal) {
        // Nothing else re-drives: the refetch waits the same backoff a
        // failed fetch does, so recovery can change the decision first.
        effects.push(tickAfter('kernel:retry', cfg.baseRetryDelayMs));
      }
      let inflight: ReadonlyMap<string, InflightRequest> = state.scheduling.inflight;
      if (fatal) {
        // Stop the world for this buffer: whatever is in flight will only
        // feed the same failure again.
        const pruned = new Map(state.scheduling.inflight);
        for (const [token, request] of state.scheduling.inflight) {
          if (request.sbId === msg.sbId) {
            effects.push({ kind: 'abort', token });
            pruned.delete(token);
          }
        }
        inflight = pruned;
      }
      return [
        {
          ...state,
          buffers,
          bufferErrors,
          lifecycle: { phase },
          scheduling: { ...scheduling, inflight },
        },
        effects,
      ];
    }

    case 'QUOTA_EXCEEDED': {
      const boundary = Math.max(0, state.playback.currentTime - cfg.backBufferSeconds);
      if (boundary <= 0) {
        // Nothing behind the playhead to evict. Report; recovery is a stage.
        return [state, [{ kind: 'emit', event: 'quota:exhausted', payload: { sbId: msg.sbId } }]];
      }
      return [state, [{ kind: 'remove', sbId: msg.sbId, start: 0, end: boundary }]];
    }

    case 'TIME_UPDATE': {
      // Before the seek to a start position, the element still reads 0.
      const currentTime =
        state.playback.start !== undefined ? state.playback.currentTime : msg.currentTime;
      const moved: KernelState = {
        ...state,
        playback: { ...state.playback, currentTime, buffered: msg.buffered },
      };
      return driveScheduling(moved, hooks, cfg);
    }

    case 'SEEKING': {
      // Seeking out of the ended phase resumes an ordinary ready state.
      const phase = state.lifecycle.phase === 'ended' ? 'ready' : state.lifecycle.phase;
      // A seek that lands just before what every buffer already holds
      // moves into it now. No append is on its way to move it later, and
      // Chrome and WebKit wait at such a seek.
      const to = seekIntoBuffered(state.buffers, msg.to);
      // A page that writes `currentTime` gets what the SEEK command gives:
      // the requests for the place it left end here. The scheduling pass
      // that follows this fact then fetches for the new position at once.
      const [kept, aborts] = abortPassed(state, to ?? msg.to);
      return [
        {
          ...kept,
          lifecycle: { phase },
          // What a buffer received describes one run of appends: a segment
          // that left nothing as the first of a run can land whole after
          // the one before it, and a part continues only the part appended
          // right before it. A seek starts a new run, so the memory goes.
          buffers: forgetAppended(state.buffers),
          // A segment that shows no range in its slot then loads again, and
          // that fetch answers the seek. The breaker counts from here, or a
          // page that seeks to one place six times would end playback.
          scheduling: clearRepeat(kept.scheduling),
          playback: { ...state.playback, currentTime: to ?? msg.to, seeking: true },
        },
        to === null ? aborts : [...aborts, { kind: 'seekElement', to }],
      ];
    }

    case 'SEEKED': {
      return [
        { ...state, playback: { ...state.playback, currentTime: msg.at, seeking: false } },
        [],
      ];
    }

    case 'STALLED': {
      // A stall before the first timeupdate (play pressed at a position
      // with no data, say) is the first the kernel hears of what the
      // element holds. Refresh the buffered view so recovery can act on it.
      const stalled: KernelState =
        msg.buffered !== undefined
          ? {
              ...state,
              playback: { ...state.playback, currentTime: msg.at, buffered: msg.buffered },
            }
          : state;
      return [stalled, [{ kind: 'emit', event: 'playback:stalled', payload: { at: msg.at } }]];
    }

    case 'ENCRYPTED': {
      return [
        state,
        [
          {
            kind: 'emit',
            event: 'drm:encrypted',
            payload: { initDataType: msg.initDataType, initData: msg.initData },
          },
        ],
      ];
    }

    case 'LIVE_WINDOW_CHANGED': {
      const firstWindow = state.live === null;
      const withLive: KernelState = {
        ...state,
        live: { span: { start: msg.start, end: msg.end }, edge: msg.edge },
      };
      // The availability span is what the element may seek within. MSE
      // derives `seekable` from the duration unless told otherwise, so a
      // live presentation without a declared duration gets an infinite one
      // on its first span and the span itself as the seekable range on
      // every update. Native controls then scrub the DVR span and clamp
      // seeks into it, instead of offering 0 to the buffered end.
      const spanEffects: Effect[] = [];
      if (firstWindow && state.presentation?.duration === undefined) {
        spanEffects.push({ kind: 'setDuration', seconds: Number.POSITIVE_INFINITY });
      }
      spanEffects.push({ kind: 'setLiveSeekableRange', start: msg.start, end: msg.end });
      // On the first availability update of a live stream, start at the live
      // edge instead of the beginning of what can be a long DVR span (hours
      // behind). The playhead moves to the edge, the element seeks there, and
      // scheduling then fills the buffer at the edge, not at the span start.
      if (
        firstWindow &&
        state.playback.start === undefined &&
        msg.edge > state.playback.currentTime + 1
      ) {
        const to = edgeStart(msg.start, msg.edge);
        const seeked: KernelState = {
          ...withLive,
          playback: { ...withLive.playback, currentTime: to },
        };
        const [scheduled, effects] = driveScheduling(seeked, hooks, cfg);
        return [scheduled, [...spanEffects, { kind: 'seekElement', to }, ...effects]];
      }
      // A load with a start position starts there when the live range holds it,
      // and at the edge when it does not.
      const start = state.playback.start;
      if (firstWindow && start !== undefined) {
        const inside = start >= msg.start && start <= msg.edge;
        const to = inside ? start : edgeStart(msg.start, msg.edge);
        const { start: _, ...rest } = withLive.playback;
        const seeked: KernelState = { ...withLive, playback: { ...rest, currentTime: to } };
        const [scheduled, effects] = driveScheduling(seeked, hooks, cfg);
        return [scheduled, [...spanEffects, { kind: 'seekElement', to }, ...effects]];
      }
      const [scheduled, effects] = driveScheduling(withLive, hooks, cfg);
      return [scheduled, [...spanEffects, ...effects]];
    }

    case 'TICK': {
      // Slices own their tokens; the kernel has nothing to do.
      return [state, []];
    }

    case 'ENDED': {
      if (state.lifecycle.phase !== 'ready') return [state, []];
      return [
        { ...state, lifecycle: { phase: 'ended' } },
        [{ kind: 'emit', event: 'playback:ended', payload: { at: msg.at } }],
      ];
    }

    case 'THROUGHPUT_SAMPLE': {
      return [
        {
          ...state,
          stats: {
            throughputEwma: ewma(state.stats.throughputEwma, msg.bps, cfg.ewmaAlpha),
            throughputFastEwma: ewma(state.stats.throughputFastEwma, msg.bps, cfg.ewmaFastAlpha),
          },
        },
        [],
      ];
    }
  }
}

/**
 * Hooks resolved at composition time, closure configuration like slices
 * and config: a replay must rebuild the reducer with the same hooks.
 */
export interface ReducerHooks {
  /** The abr stage's chooser, when one is registered. */
  readonly abr?: AbrChooser | null;
  /** The switch policy codec-switch registers; the kernel default otherwise. */
  readonly switchPolicy?: SwitchPolicy | null;
  /**
   * The manifest MIME types the composition's adapters parse, normalized
   * (`Composition.manifestTypes`). A LOAD carrying a `mimeType` outside the
   * set fails before fetching. Absent, no pre-fetch check runs; the
   * unclaimed-bytes check still reports an unsupported manifest. A replay
   * must pass the same set the recording ran with.
   */
  readonly manifestTypes?: ReadonlySet<string>;
  /**
   * Whether the browser decodes a full MSE type; the facade asks the MSE
   * layer. Renditions it rejects are excluded when a manifest loads.
   * Absent, every declared codec counts as decodable. A replay must answer
   * as the recording's browser did.
   */
  readonly decodable?: (type: string) => boolean;
  /**
   * The composition's media-time probe, when one is registered. Its
   * readings arrive on SEGMENT_LOADED facts; the reducer only asks whether
   * it exists, to hold a companion track's fetch until the lead track's
   * segment settles the epoch. A replay must register one the same way.
   */
  readonly timeProbe?: MediaTimeProbe | null;
}

/**
 * The buffer-goal loop, run on TIME_UPDATE. Pure: rendition choice comes
 * from arbitration over state, buffer knowledge from the ranges snapshots
 * the updateend facts carried into state. Live presentations wait for
 * the live stages to supply availability bounds; until then nothing is
 * scheduled.
 */
function driveScheduling(state: KernelState, hooks: ReducerHooks, cfg: KernelConfig): Reduction {
  if (state.lifecycle.phase !== 'ready' || state.presentation === null) return [state, []];
  // Live schedules only once a live stage has reported availability
  // bounds; the kernel never computes an edge itself.
  if (state.presentation.isLive && state.live === null) return [state, []];

  const effects: Effect[] = [];
  const tracks: ScheduleTrackInput[] = [];
  const initFetches: Array<{
    trackId: string;
    /** Absent for a cue track, whose init goes to its sink. */
    sbId?: string;
    rendition: string;
    init: NonNullable<Rendition['init']>;
  }> = [];
  let quality = state.quality;

  for (const contentType of ['video', 'audio'] as const) {
    const trackId = state.tracks.active.get(contentType);
    if (trackId === undefined) continue;
    const found = findTrackSite(state.presentation, trackId);
    if (found === null || found.track.renditions.length === 0) continue;

    const sbId = sbIdFor(contentType);
    // An append in flight means the ranges snapshot is stale: deciding on
    // it refetches the very segment being appended. Its updateend is a
    // driving fact, so waiting costs nothing.
    if ((state.buffers.get(sbId)?.pendingAppends ?? 0) > 0) continue;
    const bufferAhead =
      bufferedEndFrom(
        state.buffers.get(sbId)?.ranges ?? [],
        state.playback.currentTime,
        GAP_TOLERANCE,
      ) - state.playback.currentTime;

    // Arbitrate the rendition for this track. Memoized on quality.version:
    // TIME_UPDATE at 60 Hz reuses the last outcome until something changes.
    // With an abr chooser loaded the key also carries coarse telemetry
    // buckets, so a real throughput or buffer change re-arbitrates without
    // recomputing at frame rate.
    const memoKey =
      hooks.abr == null
        ? state.quality.version
        : `${state.quality.version}:${Math.round(state.stats.throughputEwma / 25_000)}:${Math.round(
            state.stats.throughputFastEwma / 25_000,
          )}:${Math.round((state.stats.serverThroughput ?? 0) / 25_000)}:${Math.round(bufferAhead)}:${state.quality.active}`;
    // An audio track offered in several audio groups plays the group the
    // video rendition just chosen requires, so the memo key carries it.
    const couplings = state.presentation.couplings;
    const audio = activeAudio(state);
    const outcome = arbiterFor(hooks, contentType).run(
      {
        renditions:
          contentType === 'audio'
            ? audioInGroup(
                found.track.renditions,
                audioGroup(
                  found.track.renditions,
                  couplings,
                  state.quality.constraints,
                  quality.active,
                ),
              )
            : found.track.renditions,
        constraints: state.quality.constraints,
        pinned: state.quality.pinned,
        current: state.quality.active,
        couplings,
        activeTracks: state.tracks.active,
        availableGroups: availableGroups(state),
        ...(audio !== undefined ? { audio } : {}),
        abr: hooks.abr ?? null,
        telemetry: {
          throughputEwma: state.stats.throughputEwma,
          throughputFastEwma: state.stats.throughputFastEwma,
          ...(state.stats.serverThroughput !== undefined
            ? { serverThroughput: state.stats.serverThroughput }
            : {}),
          bufferAhead,
          current: state.quality.active,
          currentTime: state.playback.currentTime,
          canSwitchTo: hooks.switchPolicy ?? canSwitchTo,
        },
      },
      contentType === 'audio' ? `${memoKey}:${quality.active}` : memoKey,
    );
    for (const event of outcome.events) effects.push(event);
    const rendition = found.track.renditions.find((r) => r.id === outcome.result.selected);
    if (rendition === undefined) continue;
    if (contentType === 'video' && quality.active !== rendition.id) {
      quality = { ...quality, active: rendition.id };
    }

    const inflight: InflightRequest[] = [];
    for (const request of state.scheduling.inflight.values()) {
      if (request.trackId === trackId) inflight.push(request);
    }
    // The buffer request rides with the first fetch decision; while that
    // fetch is in flight the SOURCEBUFFER_CREATED fact is on its way, so
    // re-requesting every tick would spam the trace.
    if (!state.buffers.has(sbId) && inflight.length === 0) {
      const codecs = typeString(rendition.mimeType, rendition.codecs);
      effects.push({ kind: 'createSourceBuffer', sbId, codecs });
    }
    // Init before media, always: while the buffer's init is not this
    // rendition's, the only fetch this track may make is the init segment.
    // One request per track makes the ordering free.
    if (
      rendition.init !== undefined &&
      state.buffers.get(sbId)?.initFor !== rendition.id &&
      inflight.length === 0
    ) {
      // Unless its bytes already arrived and wait for the buffer to open.
      // Fetching them again is the wasted request, and a slow open would
      // repeat it until the scheduling breaker called it a loop.
      if (state.scheduling.pendingInit?.get(sbId) !== rendition.id) {
        initFetches.push({ trackId, sbId, rendition: rendition.id, init: rendition.init });
      }
      continue;
    }
    const appended = state.buffers.get(sbId)?.appended;
    tracks.push({
      trackId,
      period: found.period,
      rendition,
      ranges: state.buffers.get(sbId)?.ranges ?? [],
      sbId,
      inflight,
      ...(appended !== undefined ? { appended } : {}),
    });
  }

  // Cue pipelines schedule like media, minus everything SourceBuffer:
  // ranges come from delivered coverage, there is no destination id, and
  // delivery, the init included, routes through the sink instead.
  for (const contentType of ['text', 'metadata'] as const) {
    const trackId = state.tracks.active.get(contentType);
    if (trackId === undefined) continue;
    const found = findTrackSite(state.presentation, trackId);
    const rendition = found?.track.renditions[0];
    if (found === null || rendition === undefined) continue;
    const inflight: InflightRequest[] = [];
    for (const request of state.scheduling.inflight.values()) {
      if (request.trackId === trackId) inflight.push(request);
    }
    // Cues in fMP4 have an init segment: it goes first, as for media.
    if (rendition.init !== undefined && state.cueInits.get(trackId) !== rendition.id) {
      if (inflight.length === 0) {
        initFetches.push({ trackId, rendition: rendition.id, init: rendition.init });
      }
      continue;
    }
    tracks.push({
      trackId,
      period: found.period,
      rendition,
      ranges: state.cues.get(trackId) ?? [],
      inflight,
    });
  }

  // The lead buffer settles each epoch's offset: video when the
  // presentation has it, else audio. Its init and media requests count as
  // pending, so a companion track cannot settle the epoch from its own
  // bytes while the lead is still on its way there. So does an append on
  // the lead buffer that has not ended: the lead asks for nothing until it
  // does, and an init append of the companion that ends first would let
  // the companion go ahead of it.
  const leadSbId = sbIdFor(state.tracks.active.has('video') ? 'video' : 'audio');
  const leadPending =
    initFetches.some((pending) => pending.sbId === leadSbId) ||
    (state.buffers.get(leadSbId)?.pendingAppends ?? 0) > 0 ||
    [...state.scheduling.inflight.values()].some((request) => request.sbId === leadSbId);
  const vodDuration = state.presentation.isLive ? undefined : state.presentation.duration;
  const result = schedule({
    currentTime: state.playback.currentTime,
    ...(vodDuration === undefined ? {} : { duration: vodDuration }),
    bufferGoal: state.scheduling.bufferGoal,
    tokenSeq: state.scheduling.tokenSeq + initFetches.length,
    tracks,
    liveWindow: state.presentation.isLive ? (state.live?.span ?? null) : null,
    reconciles: hooks.timeProbe != null,
    leadSbId,
    reconciled: state.timeline.reconciled,
    leadPending,
  });

  // The scheduling breaker: an identical decision repeated past the limit
  // means appends report success but nothing ever progresses, and the
  // engine would fetch the same bytes forever. Halt fatally instead.
  const decisionKey = [
    ...initFetches.map((p) => `${p.trackId}:init:${p.rendition}`),
    ...result.requests.map((r) => `${r.trackId}:${r.seq}:${r.renditionId ?? ''}`),
  ].join('|');
  let repeat = state.scheduling.repeat;
  if (decisionKey !== '') {
    repeat =
      repeat !== undefined && repeat.key === decisionKey
        ? { key: decisionKey, count: repeat.count + 1 }
        : { key: decisionKey, count: 1 };
    if (repeat.count > cfg.repeatFetchLimit) {
      effects.push({
        kind: 'emit',
        event: 'error',
        payload: {
          category: 'internal',
          code: 'INTERNAL_ASSERTION',
          fatal: true,
          recoverable: false,
          context: { reason: 'the same fetch decision repeated without progress', decisionKey },
        },
      });
      return [
        {
          ...state,
          quality,
          lifecycle: { phase: 'error' },
          scheduling: { ...state.scheduling, repeat },
        },
        effects,
      ];
    }
  }

  let tokenSeq = state.scheduling.tokenSeq;
  const inflight = new Map(state.scheduling.inflight);
  for (const pending of initFetches) {
    tokenSeq += 1;
    const token = `t${tokenSeq}:${pending.trackId}:init`;
    effects.push({
      kind: 'fetch',
      token,
      url: pending.init.url,
      ...(pending.init.byteRange !== undefined ? { range: pending.init.byteRange } : {}),
    });
    inflight.set(token, {
      token,
      trackId: pending.trackId,
      seq: -1,
      url: pending.init.url,
      ...(pending.sbId !== undefined ? { sbId: pending.sbId } : {}),
      renditionId: pending.rendition,
    });
  }
  for (const effect of result.effects) effects.push(effect);
  for (const request of result.requests) {
    inflight.set(request.token, request);
  }

  // VOD end: every track has nothing left to fetch and its buffer holds
  // media from the playhead to the announced duration. endOfStream is safe
  // to re-emit; the handler no-ops once the source has left 'open'.
  // Only SourceBuffer tracks gate the end: a subtitle playlist shorter
  // than the video must not hold the stream open.
  const mediaTracks = tracks.filter((track) => track.sbId !== undefined);
  if (
    state.presentation.duration !== undefined &&
    initFetches.length === 0 &&
    result.effects.length === 0 &&
    mediaTracks.length > 0 &&
    // A fetch still in flight would append past the end, reopen the source,
    // and leave the stream open with nothing left to end it.
    mediaTracks.every(
      (track) =>
        track.inflight.length === 0 &&
        reachesEnd(
          track.ranges,
          state.playback.currentTime,
          state.presentation?.duration ?? 0,
          0.25,
        ),
    )
  ) {
    effects.push({ kind: 'endOfStream' });
  }

  if (effects.length === 0 && quality === state.quality) return [state, []];
  return [
    {
      ...state,
      quality,
      scheduling: {
        ...state.scheduling,
        inflight,
        tokenSeq: result.tokenSeq,
        ...(repeat !== undefined ? { repeat } : {}),
      },
    },
    effects,
  ];
}

// One arbiter per hooks identity and content type: reducers built by
// createReducer share the memo across reductions, which is what makes
// 60 Hz cheap; video and audio arbitrate over different rendition sets and
// must not share a cache line.
type ArbiterPair = {
  video: ReturnType<typeof createArbiter>;
  audio: ReturnType<typeof createArbiter>;
};
const arbiters = new WeakMap<ReducerHooks, ArbiterPair>();
/**
 * Drops the arbiters' last outcome with the source. They are memoized on the
 * quality version, which the reset state starts again at 0, so an outcome
 * kept across an UNLOAD or a DETACH would answer the next source's first
 * decision with a rendition of the last one. Its video then never fetches.
 */
function forgetArbitration(hooks: ReducerHooks): void {
  arbiters.delete(hooks);
}

function arbiterFor(hooks: ReducerHooks, contentType: 'video' | 'audio') {
  let pair = arbiters.get(hooks);
  if (pair === undefined) {
    pair = { video: createArbiter(), audio: createArbiter() };
    arbiters.set(hooks, pair);
  }
  return pair[contentType];
}

const COMMAND_TYPES: Record<Command['type'], true> = {
  ATTACH: true,
  DETACH: true,
  LOAD: true,
  UNLOAD: true,
  SUSPEND: true,
  RESUME: true,
  SEEK: true,
  SEEK_TO_LIVE_EDGE: true,
  DESELECT_TRACK: true,
  SELECT_TRACK: true,
  PIN_RENDITION: true,
  RELEASE_PIN: true,
  CONSTRAIN: true,
  RELEASE_CONSTRAINT: true,
  SET_BUFFER_GOAL: true,
  THROUGHPUT_HINT: true,
  RESOLVE_RENDITION: true,
  ABORT_INFLIGHT: true,
  ADD_TRACK: true,
  SET_PROJECTION: true,
  SET_FRAME_PACKING: true,
};

export function isCommand(msg: Message): msg is Command {
  return msg.type in COMMAND_TYPES;
}

/**
 * Builds the root reducer from the built-in kernel logic plus stage slices.
 * A slice reducer receives its own slice (undefined on first run) and a
 * read-only view of kernel state. A throwing slice reducer is contained: its
 * slice keeps the previous value and an error event effect is emitted, so
 * one broken stage cannot corrupt kernel state.
 */
export function createReducer(
  slices?: Iterable<readonly [string, SliceReducer]>,
  config?: Partial<KernelConfig>,
  shared: ReducerHooks = {},
): Reducer {
  // The arbiters' memory is keyed by the hooks object, and a preload's dry
  // run builds its reducer over the very same hooks. Each reducer reads the
  // shared hooks through its own object, so it keeps its own memory: the
  // content a pre-roll preloads can no longer answer the ad's choice.
  const hooks: ReducerHooks = Object.create(shared);
  const sliceList: ReadonlyArray<readonly [string, SliceReducer]> = slices ? [...slices] : [];
  const cfg = resolveConfig(config);
  const DRIVING_FACTS = new Set([
    'MANIFEST_LOADED',
    'PLAYLIST_REFRESHED',
    'SEGMENT_LOADED',
    // A buffer that opens holding an init unblocks media scheduling, and
    // nothing else would drive it on a paused element.
    'SOURCEBUFFER_CREATED',
    'SOURCEBUFFER_UPDATEEND',
    'SEEKING',
    'SEEKED',
    'LIVE_WINDOW_CHANGED',
    // A failed fetch re-drives on a scheduled backoff TICK, not synchronously,
    // so recovery's commands change the decision before the retry fires.
    'TICK',
  ]);
  return (state, msg) => {
    // Manifest bytes answer exactly one request; the kernel notes which so
    // it can tell, after the slices ran, whether any adapter claimed them.
    const manifestRequest =
      !isCommand(msg) && msg.type === 'SEGMENT_LOADED' ? manifestRequestFor(state, msg) : null;
    let [next, effects] = isCommand(msg)
      ? reduceCommand(state, msg, cfg, hooks)
      : reduceFact(state, msg, cfg, hooks);
    // Whatever just ended playback did so while an I-frame track was
    // showing: a scan or a scrub. That is the I-frame track's failure, and
    // the stream behind it gets to play on without it.
    if (next.lifecycle.phase === 'error' && state.lifecycle.phase !== 'error') {
      const left = leaveFailedTrick(state, effects, hooks, cfg);
      if (left !== null) [next, effects] = left;
    }
    // A rejected command stops here. Acceptance is decided once, in the
    // kernel branch; a slice that saw the refused command would act on an
    // intent the kernel did not, and every slice would have to read the
    // phase to tell the two apart. `reject` is the only producer of this
    // event inside the reducer, and it never changes state.
    if (
      isCommand(msg) &&
      effects.some((effect) => effect.kind === 'emit' && effect.event === 'command:rejected')
    ) {
      return [next, effects];
    }
    // The buffer-goal loop runs on every fact that can change what to
    // fetch next. TIME_UPDATE drives inside its own reduction; the others
    // drive here, which is what makes startup work on a paused element
    // that fires no timeupdate.
    // A refresh that merged nothing changes nothing to drive.
    const merged = msg.type !== 'PLAYLIST_REFRESHED' || next.presentation !== state.presentation;
    if (!isCommand(msg) && DRIVING_FACTS.has(msg.type) && merged) {
      const [driven, driveEffects] = driveScheduling(next, hooks, cfg);
      next = driven;
      if (driveEffects.length > 0) effects = [...effects, ...driveEffects];
    }
    // An adapter claims manifest bytes by acting on them: a loop-back feed
    // of MANIFEST_LOADED or MANIFEST_FAILED, or a further fetch. Events are
    // observation, not a claim. Bytes nobody acts on would otherwise leave
    // the engine in `loading` forever, or misreport as a parse failure.
    let claimed = manifestRequest === null;
    for (const [name, slice] of sliceList) {
      try {
        const [sliceState, sliceEffects] = slice(next[name], msg, next);
        next = { ...next, [name]: sliceState };
        if (sliceEffects.length > 0) {
          effects = [...effects, ...sliceEffects];
          if (sliceEffects.some((effect) => effect.kind !== 'emit')) claimed = true;
        }
      } catch (err) {
        effects = [
          ...effects,
          {
            kind: 'emit',
            event: 'kernel:slice-error',
            payload: { slice: name, message: String(err) },
          },
        ];
      }
    }
    if (!claimed && manifestRequest !== null && next.lifecycle.phase === 'loading') {
      const [failed, failEffects] = failManifest(
        next,
        { category: 'manifest', code: 'MANIFEST_UNSUPPORTED', fatal: true, recoverable: false },
        { url: manifestRequest.url },
      );
      next = failed;
      effects = [...effects, ...failEffects];
    }
    // After the slices: a stage flushes too, recovery for one.
    const buffers = forgetFlushed(next.buffers, effects);
    if (buffers !== next.buffers) next = { ...next, buffers };
    // A failed engine starts nothing: no fetch, no timer, no append, from
    // the kernel or from any stage. Reports and aborts still go out. A
    // response or a timer already on its way lands here and ends here, so
    // every loop (playlist reloads, steering, retries) stops on its own.
    if (next.lifecycle.phase === 'error') {
      effects = effects.filter((effect) => effect.kind === 'emit' || effect.kind === 'abort');
    }
    return [next, effects];
  };
}
