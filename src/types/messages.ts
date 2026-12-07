/**
 * The message taxonomy. Commands are rejectable intent from the consumer or
 * a stage. Facts are the world reporting what already happened; the reducer
 * may never reject one. Effects are inert descriptors executed outside the
 * reducer.
 *
 * Commands and facts are distinguished by disjoint `type` literal unions, not
 * by a brand field. A brand would force casts or constructors at every
 * creation site, and the diagnostic trace must replay from plain JSON.
 */
import type { MatteboxError } from './error.js';
import type {
  ByteRange,
  ContentType,
  DateRange,
  Presentation,
  ProtectionInfo,
  Rendition,
  Segment,
  SegmentRef,
  TileGrid,
  TimeRangesSnapshot,
  Track,
  TrackId,
} from './ir.js';
import type { ApplyStrategy, Constraint } from './quality.js';

/** Everything a sink or transform needs to know about the bytes it was handed. */
export interface SegmentMeta {
  readonly trackId: TrackId;
  readonly renditionId: string;
  readonly contentType: ContentType;
  readonly seq: number;
  /** Start in presentation time, in seconds. */
  readonly start: number;
  readonly duration: number;
  /** True for an init segment; `seq` is then meaningless. */
  readonly isInit: boolean;
  readonly discontinuity?: boolean;
  /** The timeline epoch the segment belongs to, the same name in every track of the period. */
  readonly epoch?: string;
  /** For text and metadata: the cue format key, such as `text/vtt` or `application/mp4;stpp`. */
  readonly format?: string;
}

/**
 * Data that survives structured clone: no functions, no promises, no DOM
 * references. Effects and cue payloads are constrained to this so the
 * reducer stays testable and the ring buffer stays dumpable.
 */
export type Serializable =
  | string
  | number
  | boolean
  | null
  | undefined
  | ArrayBuffer
  | Uint8Array
  | readonly Serializable[]
  | { readonly [key: string]: Serializable };

/** One parsed cue as plain data. Sinks turn these into VTTCue or metadata cues. */
export interface CueDescriptor {
  readonly id?: string;
  /** Start in presentation time, in seconds. */
  readonly start: number;
  readonly end: number;
  readonly text?: string;
  /** WebVTT cue settings, verbatim ("line:90% align:center"). The sink applies known keys. */
  readonly settings?: string;
  readonly payload?: Serializable;
}

/** Rejectable intent, entering through `dispatch`. */
export type Command =
  | { readonly type: 'ATTACH'; readonly element: HTMLMediaElement }
  | { readonly type: 'DETACH' }
  | {
      readonly type: 'LOAD';
      readonly url: string;
      readonly mimeType?: string;
      /**
       * What a preload of this URL started from. The load starts from the
       * same, so it picks the rendition whose bytes were kept.
       */
      readonly seed?: LoadSeed;
      /** The presentation time to start from, in seconds. Omitted: 0, or the live edge. */
      readonly start?: number;
    }
  | { readonly type: 'UNLOAD' }
  /** Stops every request while the source stays loaded. Accepted in the ready phase only. */
  | { readonly type: 'SUSPEND' }
  /** Fetching starts again. A live presentation reloads its playlists first. */
  | { readonly type: 'RESUME' }
  | { readonly type: 'SEEK'; readonly to: number }
  | { readonly type: 'SEEK_TO_LIVE_EDGE' }
  | {
      readonly type: 'SELECT_TRACK';
      readonly trackId: TrackId;
      /**
       * How the switch reaches a media buffer already holding the previous
       * track. `now` (the default, a viewer's choice) flushes from the
       * playhead's segment; `soon` (a coupling following a video switch)
       * flushes from a boundary ahead, so the buffer never runs dry under
       * the playhead; `next` continues at the buffered end.
       */
      readonly apply?: ApplyStrategy;
    }
  | { readonly type: 'DESELECT_TRACK'; readonly contentType: ContentType }
  | { readonly type: 'PIN_RENDITION'; readonly renditionId: string; readonly apply: ApplyStrategy }
  | { readonly type: 'RELEASE_PIN' }
  | { readonly type: 'CONSTRAIN'; readonly source: string; readonly constraint: Constraint }
  | { readonly type: 'RELEASE_CONSTRAINT'; readonly source: string }
  | { readonly type: 'SET_BUFFER_GOAL'; readonly seconds: number }
  /** A throughput estimate from outside the engine (CMSD `etp`), bits per second; null forgets it. */
  | { readonly type: 'THROUGHPUT_HINT'; readonly bps: number | null }
  /**
   * Asks the adapters to resolve a rendition's segments although it is not
   * playing: an HLS media playlist or a DASH index. A frame preview reads
   * the I-frame track this way while the normal stream plays.
   */
  | { readonly type: 'RESOLVE_RENDITION'; readonly renditionId: string }
  | { readonly type: 'ABORT_INFLIGHT'; readonly trackId?: TrackId }
  /**
   * Adds a track the media revealed and the manifest did not declare, such
   * as in-band captions found in the video. It joins every period and stays
   * across playlist merges until the source changes. Rejected without a
   * presentation, or when a track with the same id exists.
   */
  | { readonly type: 'ADD_TRACK'; readonly track: Track }
  /**
   * Gives a rendition the projection its media states and its manifest did
   * not, such as the boxes of an MP4 init segment. It stays across playlist
   * merges until the source changes. Rejected without a presentation, for
   * an unknown rendition, and for one that has a projection: the manifest
   * wins.
   */
  | {
      readonly type: 'SET_PROJECTION';
      readonly renditionId: string;
      readonly projection: NonNullable<Rendition['projection']>;
    }
  /**
   * Gives a rendition the frame packing its media states and its manifest
   * did not, as SET_PROJECTION does for the projection, with the same
   * rejections: the manifest wins.
   */
  | {
      readonly type: 'SET_FRAME_PACKING';
      readonly renditionId: string;
      readonly framePacking: NonNullable<Rendition['framePacking']>;
    };

/** The world reporting what already happened, entering through `absorb`. Never rejectable. */
export type Fact =
  | { readonly type: 'ELEMENT_ATTACHED'; readonly element: HTMLMediaElement }
  | { readonly type: 'MEDIASOURCE_OPEN' }
  | { readonly type: 'MEDIASOURCE_CLOSED' }
  | { readonly type: 'MANIFEST_LOADED'; readonly presentation: Presentation }
  | { readonly type: 'MANIFEST_FAILED'; readonly error: MatteboxError }
  | {
      /**
       * One rendition's segment list is known: a media playlist loaded or
       * reloaded, or a DASH index resolved. The kernel merges it into the
       * presentation it holds when the fact lands. A full presentation
       * snapshot would be stale by then whenever another rendition merged
       * in between, and would undo that merge.
       */
      readonly type: 'PLAYLIST_REFRESHED';
      readonly trackId: TrackId;
      /** The rendition to merge into. Without it the fact is recorded and nothing merges. */
      readonly renditionId?: string;
      readonly mediaSequence: number;
      /** The rendition's segments, already on the presentation timeline. */
      readonly segments: readonly Segment[];
      /** The rendition's init segment, when the playlist names one. */
      readonly init?: SegmentRef;
      /** The tile grid, when the playlist is an image playlist that declares one (EXT-X-TILES). */
      readonly tiles?: TileGrid;
      /** Protection the playlist declares. It applies to a track that declares none. */
      readonly protection?: ProtectionInfo | null;
      /**
       * Whether the playlist is complete (HLS EXT-X-ENDLIST). Present, it
       * decides the presentation's liveness and, when true, extends the
       * duration to cover these segments. Absent, liveness stays as it is.
       */
      readonly endlist?: boolean;
      /** Live refresh cadence in seconds. Applies while the playlist is not complete. */
      readonly updatePeriod?: number;
      /** Seconds behind the playlist's end to hold playback. Applies while the playlist is not complete. */
      readonly holdBack?: number;
      /** The playlist plays from parts: a low-latency stream. Applies while the playlist is not complete. */
      readonly lowLatency?: boolean;
      /** A wall-clock anchor on the presentation timeline. Applies while the playlist is not complete. */
      readonly dateAnchor?: { readonly wallClock: number; readonly presentationTime: number };
      /** The playlist's date ranges, replacing the rendition's. */
      readonly dateRanges?: readonly DateRange[];
    }
  | {
      /**
       * Complete media chunks of a segment still arriving, appended before
       * the rest of it exists (chunked CMAF, ISO/IEC 23000-19 §7.3.3). The
       * segment's own SEGMENT_LOADED follows with the bytes after the last
       * chunk, which may be none.
       */
      readonly type: 'SEGMENT_CHUNK';
      readonly trackId: TrackId;
      readonly seq: number;
      readonly token: string;
      readonly bytes: ArrayBuffer;
      /** The decode time the chunk starts at, as on SEGMENT_LOADED. */
      readonly mediaStart?: number;
    }
  | {
      readonly type: 'SEGMENT_LOADED';
      readonly trackId: TrackId;
      readonly seq: number;
      /**
       * The fetch effect's token. The reducer matches the request by it, so
       * a late response for an aborted request never masquerades as the
       * refetch that replaced it (same track, same sequence, other
       * rendition: the bytes would decode against the wrong init segment).
       */
      readonly token?: string;
      readonly bytes: ArrayBuffer;
      readonly rtt: number;
      readonly size: number;
      /**
       * The URL a redirect led to, when the response came from one. A
       * manifest or playlist resolves its relative URIs against it, not
       * against the URL asked for (RFC 3986 §5.1.3), as hls.js and dash.js do.
       */
      readonly url?: string;
      /**
       * The bytes and milliseconds a throughput sample covers, when that is
       * not the whole response. A server that holds a request until the
       * resource exists (an LL-HLS preload hint), or sends a segment as the
       * encoder writes it (chunked CMAF), spends time waiting, not sending.
       * The sample leaves that time out, and a zero `ms` means no sample.
       */
      readonly transfer?: { readonly bytes: number; readonly ms: number };
      /**
       * The response's Date header in epoch seconds, on a HEAD request and
       * on a manifest, playlist, or init segment, when the header is
       * readable: a time server's answer (DASH UTCTiming `http-head`), or
       * the time an MPD left the server.
       */
      readonly serverDate?: number;
      /** Wall clock at receipt, epoch seconds. Live edge arithmetic input; the reducer never reads a clock. */
      readonly wallClock?: number;
      /**
       * The decode time the media bytes start at, in seconds of their own
       * clock, read by the composition's time probe after the transform
       * pipeline. The reducer settles the segment's epoch offset from it.
       * Absent without a probe, for init segments, and when the bytes
       * carry no readable clock.
       */
      readonly mediaStart?: number;
    }
  | {
      readonly type: 'SEGMENT_FAILED';
      readonly trackId: TrackId;
      readonly seq: number;
      readonly status?: number;
      /** The rendition the failed request belonged to, when the transport knew it. */
      readonly renditionId?: string;
      /** The request was for a preload hint, which a server may drop: no error and no recovery. */
      readonly preload?: boolean;
      readonly error: MatteboxError;
    }
  | { readonly type: 'SOURCEBUFFER_CREATED'; readonly sbId: string; readonly codecs: string }
  | {
      readonly type: 'SOURCEBUFFER_UPDATEEND';
      readonly sbId: string;
      /**
       * Snapshot of the buffer's real ranges at updateend. Browsers coalesce
       * and round appended ranges, so state tracks what the buffer reports,
       * not what was appended. Optional: a detach race may have no buffer
       * left to read.
       */
      readonly ranges?: TimeRangesSnapshot;
    }
  | { readonly type: 'SOURCEBUFFER_ERROR'; readonly sbId: string; readonly error: MatteboxError }
  | { readonly type: 'QUOTA_EXCEEDED'; readonly sbId: string }
  | {
      readonly type: 'TIME_UPDATE';
      readonly currentTime: number;
      readonly buffered: TimeRangesSnapshot;
      /** Wall clock at the event, epoch seconds. Slides live windows between refreshes. */
      readonly wallClock?: number;
    }
  | { readonly type: 'SEEKING'; readonly to: number }
  | { readonly type: 'SEEKED'; readonly at: number }
  | {
      readonly type: 'STALLED';
      readonly at: number;
      /**
       * What the element holds when it stalls. Before the first
       * timeupdate the kernel's buffered view is empty, and a stall at the
       * start position with a hole before the first keyframe needs this to
       * be jumped.
       */
      readonly buffered?: TimeRangesSnapshot;
    }
  | {
      readonly type: 'ENCRYPTED';
      readonly initDataType: string;
      readonly initData: ArrayBuffer;
    }
  | { readonly type: 'THROUGHPUT_SAMPLE'; readonly bps: number; readonly trackId: TrackId }
  | { readonly type: 'ENDED'; readonly at: number }
  /** The element reported its own error (HTMLMediaElement.error). Playback cannot continue. */
  | { readonly type: 'MEDIA_ERROR'; readonly error: MatteboxError }
  | {
      /** A scheduled timer fired. The kernel ignores it; slices match on their own token. */
      readonly type: 'TICK';
      readonly token: string;
      /** Wall clock at firing, epoch seconds, stamped by the schedule runner. */
      readonly wallClock?: number;
    }
  | {
      /**
       * A live stage recomputed the availability window. `end` bounds what
       * the scheduler may fetch; `edge` is where seekToLiveEdge lands,
       * behind `end` by the hold-back.
       */
      readonly type: 'LIVE_WINDOW_CHANGED';
      readonly start: number;
      readonly end: number;
      readonly edge: number;
    };

/**
 * The inputs of a load's first rendition choice: the throughput estimate
 * and the constraints that name no rendition. A preload records them, and
 * the load of the same URL starts from them.
 */
export interface LoadSeed {
  readonly throughputEwma: number;
  readonly throughputFastEwma: number;
  readonly constraints: ReadonlyArray<readonly [string, Constraint]>;
}

export type Message = Command | Fact;

/**
 * Inert descriptors executed by the effect runner. Plain serializable data:
 * no closures, no promises, no DOM references. Every asynchronous effect
 * carries a `token` so its result can be correlated and `abort` can target
 * it. An effect's outcome always re-enters as a fact, never as a command.
 */
export type Effect =
  | {
      readonly kind: 'fetch';
      readonly token: string;
      readonly url: string;
      readonly range?: ByteRange;
      readonly timeout?: number;
      /** HEAD asks for the headers alone: the fact carries no bytes and the Date header. */
      readonly method?: 'HEAD';
      /**
       * The rendition a stage's fetch serves (a media playlist, an index).
       * A failure then names it, so content steering counts it toward
       * failover. The kernel's own fetches carry it in their request record.
       */
      readonly renditionId?: string;
    }
  | { readonly kind: 'abort'; readonly token: string }
  /** Drops every SourceBuffer and the MediaSource, and attaches a fresh MediaSource to the element. */
  | { readonly kind: 'resetSource' }
  | { readonly kind: 'createSourceBuffer'; readonly sbId: string; readonly codecs: string }
  | {
      /**
       * Bytes for a SourceBuffer, already in their final form: the transform
       * pipeline ran between the network and the SEGMENT_LOADED fact.
       */
      readonly kind: 'append';
      readonly sbId: string;
      readonly data: ArrayBuffer;
      /**
       * The bytes start a coded frame group of their own: the parser is
       * reset before they are appended (W3C Media Source Extensions,
       * `SourceBuffer.abort()`). Set for a whole segment of an I-frame
       * track, whose frames land in any order.
       */
      readonly group?: true;
    }
  | {
      readonly kind: 'remove';
      readonly sbId: string;
      readonly start: number;
      readonly end: number;
      /**
       * The element seeks to its own position when the removal ends, so
       * the decoder starts again on what the buffer receives next. A seek
       * written before the removal finds the removed content, and a
       * browser that read from it does not end the seek on the content
       * that replaces it.
       */
      readonly restart?: true;
    }
  | { readonly kind: 'changeType'; readonly sbId: string; readonly codecs: string }
  | { readonly kind: 'setTimestampOffset'; readonly sbId: string; readonly offset: number }
  | { readonly kind: 'endOfStream'; readonly reason?: 'network' | 'decode' }
  | { readonly kind: 'setDuration'; readonly seconds: number }
  /** Publishes the live window as the element's seekable range (MSE setLiveSeekableRange). */
  | { readonly kind: 'setLiveSeekableRange'; readonly start: number; readonly end: number }
  | { readonly kind: 'seekElement'; readonly to: number }
  | {
      readonly kind: 'emitCues';
      readonly trackId: TrackId;
      readonly cues: readonly CueDescriptor[];
    }
  | {
      /**
       * Routes one segment's bytes through the transform pipeline into the
       * registered sink for a cue content type. The media path appends to a
       * SourceBuffer instead; this is its peer for text and metadata.
       */
      readonly kind: 'deliver';
      readonly trackId: TrackId;
      readonly contentType: ContentType;
      readonly data: ArrayBuffer;
      readonly meta: SegmentMeta;
    }
  | {
      readonly kind: 'clearCues';
      readonly trackId: TrackId;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: 'schedule';
      readonly token: string;
      readonly delayMs: number;
      readonly then: Message;
    }
  | { readonly kind: 'emit'; readonly event: string; readonly payload: Serializable };
