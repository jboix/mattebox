/**
 * The facade: flat and namespaced. Stages extend it by registering
 * namespaces, never by assigning onto it. The engine never shadows a
 * standard HTMLMediaElement member; `media` hands back the element itself.
 */
import type { Track, TrackId } from './ir.js';
import type { KernelConfig, KernelState, TracedError, TraceEntry } from './kernel.js';
import type { LoadOptions, PreloadOptions } from './load.js';
import type { Command } from './messages.js';
import type { QualityApi } from './quality.js';
import type {
  Listener,
  Stage,
  TransportRequestDraftView,
  TransportResponseView,
  Unsubscribe,
} from './stage.js';

/** The tracks of one content type. */
export interface TypedTracks {
  /**
   * The tracks `select` can play. It leaves out an I-frame track, a track no
   * stage renders, and one the browser cannot decode. A menu lists these.
   */
  readonly available: readonly Track[];
  /** The selected track, or null. */
  readonly active: Track | null;
  /** Selects a track by its id. The id of another content type is rejected. */
  select(trackId: TrackId): void;
}

/** Tracks a page can turn off: text and metadata. Video and audio always keep a selection. */
export interface CueTracks extends TypedTracks {
  /** Stops the cue pipeline and clears its cues. */
  off(): void;
}

/**
 * Track enumeration and selection, per content type. Chromium never
 * shipped AudioTrackList, so the engine owns the list and mirrors into
 * native where present.
 */
export interface TracksApi {
  readonly video: TypedTracks;
  readonly audio: TypedTracks;
  readonly text: CueTracks;
  readonly metadata: CueTracks;
  /** Every track the manifest declares: images, I-frame tracks and the ones that cannot play included. */
  readonly all: readonly Track[];
}

export interface StatsApi {
  /** Exponentially weighted moving average of measured throughput, in bits per second. */
  readonly throughput: number;
  /**
   * The entries kept, oldest first: none unless `traceCapacity` asks for a
   * ring. `on('trace')` hands every entry over as it happens, bytes replaced
   * by their length, for a page that keeps its own history.
   */
  trace(): readonly TraceEntry[];
  /** The current kernel state, read-only. Diagnosability surface: the playground's panels draw from it. */
  snapshot(): Readonly<KernelState>;
}

/** The mutable request draft transport hooks receive. Structural twin of the transport module's type. */
export type { TransportRequestDraftView } from './stage.js';

/** Network-layer configuration: hooks and overrides the transport applies. */
export interface TransportConfig {
  readonly retry?: {
    readonly maxAttempts?: number;
    readonly baseDelayMs?: number;
    readonly factor?: number;
    readonly maxDelayMs?: number;
    readonly retryStatuses?: readonly number[];
  };
  /** Replaces the network entirely: the fault-injection point. */
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  readonly requestHooks?: ReadonlyArray<(req: TransportRequestDraftView) => void>;
  readonly responseHooks?: ReadonlyArray<(res: TransportResponseView) => void>;
}

/**
 * A URL of the same content a receiver can play on its own, an HLS
 * playlist in practice. Passing one on attach adds it to the element as a
 * second `<source>`, which is what makes Safari offer an AirPlay target
 * during MediaSource playback.
 */
export interface AirplaySource {
  readonly url: string;
  /** Default `application/x-mpegURL`, the type Safari matches for AirPlay. */
  readonly type?: string;
}

export interface AttachOptions {
  /** The AirPlay source alternative. Without one, remote playback is disabled on Safari. */
  readonly airplay?: AirplaySource;
}
export type { LoadOptions, PreloadOptions } from './load.js';

export interface MatteboxOptions {
  /** Stage factories to install, in order. Omitted means kernel only, which is a complete working player. */
  readonly stages?: readonly Stage[];
  /** Kernel tuning overrides. Every knob has a default. */
  readonly config?: Partial<KernelConfig>;
  /** Network hooks and overrides: cmcd, content steering, fault injection. */
  readonly transport?: TransportConfig;
}

/**
 * The kernel-owned facade surface. Namespaces contributed by stages
 * ('live', 'drm', 'thumbnails', ...) are absent unless the stage is loaded;
 * `'live' in engine` is the feature test. See `Mattebox` in the package
 * entry, which layers the merged namespaces on top of this.
 */
export interface MatteboxBase {
  /** The attached element, unwrapped, or null before attach. */
  readonly media: HTMLMediaElement | null;
  readonly quality: QualityApi;
  readonly tracks: TracksApi;
  readonly stats: StatsApi;
  /** The last fatal error, with the trace attached, or null. */
  readonly error: TracedError | null;
  attach(el: HTMLMediaElement, options?: AttachOptions): Promise<void>;
  /** Idempotent and safe to call from an error state. */
  detach(): Promise<void>;
  load(url: string, options?: LoadOptions): void;
  /**
   * Fetches a source's manifest now, so a later `load` of the same URL
   * starts without that round trip, while the current source plays on.
   * With `segments`, it also fetches the playlists, the init segments and
   * the first media segments that load would ask for. Resolves when the
   * bytes are kept; rejects when the manifest fails or no composed
   * protocol reads `mimeType`.
   */
  preload(url: string, options?: PreloadOptions): Promise<void>;
  unload(): void;
  /**
   * Stops every request while the element stays attached and its buffers
   * stay: a freeze for casting, or for a page in the background. Expects a
   * paused element. Accepted in the ready phase only; anywhere else the
   * reducer rejects it and nothing changes.
   */
  suspend(): void;
  /**
   * Fetching starts again from the playhead. A live presentation reloads
   * its playlists and rejoins at the edge, the way a fresh load does.
   */
  resume(): void;
  dispatch(cmd: Command): void;
  /** Every capability the loaded stages provide. */
  capabilities(): Iterable<string>;
  /**
   * Whether a composed adapter parses manifests of this MIME type. Case and
   * parameters are ignored. Pair it with the element's own `canPlayType`
   * to route a source between the engine and native playback; the engine
   * never sets `src` itself.
   */
  accepts(mimeType: string): boolean;
  on(event: string, fn: Listener): Unsubscribe;
}
