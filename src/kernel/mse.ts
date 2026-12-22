/**
 * MediaSource lifecycle and the effect handlers that touch it. This is the
 * boundary module: facts about the media pipeline enter the loop here, and
 * buffer effects are executed here through per-buffer append queues.
 *
 * ManagedMediaSource is preferred where available (Safari): the OS can
 * reclaim buffer under memory pressure, and some iOS paths require it.
 * The blob-URL fallback revokes in the sourceopen handler, not on detach;
 * revoking on detach is the classic leak.
 *
 * With an AirPlay source alternative the element is attached through two
 * `<source>` children instead: the MediaSource first, a natively playable
 * URL of the same content second. Safari plays the first and offers the
 * second to an AirPlay target, which is the only way to reach a receiver
 * from MediaSource playback.
 */
import type { AttachOptions } from '../types/facade.js';
import type { SbId } from '../types/kernel.js';
import type { Fact } from '../types/messages.js';
import type { AppendQueue } from './append-queue.js';
import { createAppendQueue } from './append-queue.js';
import type { EffectRunner } from './effects.js';
import { createEvictor } from './evictor.js';

/** Minimal view of ManagedMediaSource; the TypeScript DOM lib does not ship it. */
type ManagedMediaSourceCtor = {
  new (): MediaSource;
  isTypeSupported(type: string): boolean;
};

function managedMediaSource(): ManagedMediaSourceCtor | undefined {
  return (globalThis as { ManagedMediaSource?: ManagedMediaSourceCtor }).ManagedMediaSource;
}

/**
 * Whether the MediaSource this module opens accepts a full MSE type. Without
 * MSE (a worker, a test) every type counts as decodable: nothing is filtered.
 */
export function decodable(type: string): boolean {
  const ctor = managedMediaSource() ?? globalThis.MediaSource;
  return ctor === undefined ? true : ctor.isTypeSupported(type);
}

/** Whether a SourceBuffer type names its codecs; a bare `video/mp4` does not. */
function declaresCodecs(type: string): boolean {
  return /codecs\s*=/i.test(type);
}

export interface MseControllerOptions {
  readonly absorb: (fact: Fact) => void;
  /** 'auto' prefers srcObject; 'object-url' forces the blob fallback (used by tests). */
  readonly attachMode?: 'auto' | 'object-url';
  /** Feature-detects by default; false forces plain MediaSource even on Safari. */
  readonly preferManaged?: boolean;
  readonly backBufferSeconds?: number;
  readonly maxEvictionPasses?: number;
  /**
   * Reads a full type from a segment's bytes. When present, a
   * createSourceBuffer effect whose type names no codecs (a bare media
   * playlist) is held until the first append, and the buffer opens with the
   * type read from those bytes. When it reads nothing, or when absent, the
   * bare type is tried as given: some browsers accept it.
   */
  readonly inferType?: (bytes: Uint8Array) => string | null;
}

export interface MseDiagnostics {
  readonly liveObjectUrls: number;
  readonly liveListeners: number;
  readonly sourceBuffers: number;
}

export interface MseController {
  /** Docs-09 attach sequence. Throws when the element is already occupied. */
  attach(el: HTMLMediaElement, options?: AttachOptions): void;
  /** Docs-09 detach sequence. Idempotent and safe from an error state. */
  detach(): void;
  registerHandlers(runner: EffectRunner): void;
  isManaged(): boolean;
  readyState(): ReadyState | 'detached';
  buffered(sbId: SbId): ReadonlyArray<{ start: number; end: number }>;
  diagnostics(): MseDiagnostics;
}

type ReadyState = MediaSource['readyState'];

interface TrackedBuffer {
  readonly sb: SourceBuffer;
  readonly queue: AppendQueue;
}

export function createMseController(options: MseControllerOptions): MseController {
  const { absorb } = options;
  const evictor = createEvictor({
    ...(options.backBufferSeconds !== undefined
      ? { backBufferSeconds: options.backBufferSeconds }
      : {}),
    ...(options.maxEvictionPasses !== undefined ? { maxPasses: options.maxEvictionPasses } : {}),
  });

  let element: HTMLMediaElement | null = null;
  /** sourceopen has fired for the current MediaSource. */
  let opened = false;
  /** createSourceBuffer requests that arrived before sourceopen. */
  const pendingCreates: Array<{ sbId: SbId; codecs: string }> = [];
  /** The createSourceBuffer effect handler, hoisted so sourceopen can flush the pending requests. */
  let createSourceBuffer: (effect: { sbId: SbId; codecs: string }) => void = () => {};
  let mediaSource: MediaSource | null = null;
  let managed = false;
  const buffers = new Map<SbId, TrackedBuffer>();
  /** Buffers requested without codecs, waiting for their first bytes to be typed. */
  const deferred = new Map<SbId, string>();
  /** Appends that arrived while their buffer's create was still pending. */
  const heldAppends = new Map<SbId, ArrayBuffer[]>();
  /**
   * Per buffer, the type it was created or last switched with, and the type
   * the probe read from its last init segment. A failed append names both
   * when they differ, so a manifest that declared the wrong codec shows.
   */
  const types = new Map<SbId, { declared: string; probed: string | null }>();
  let objectUrl: string | null = null;
  let liveObjectUrls = 0;
  /** The `<source>` children this controller added, to take back on detach. */
  let sourceNodes: HTMLSourceElement[] = [];
  /** The options of the current attach, so a reset reattaches the same way. */
  let attachOptions: AttachOptions | undefined;
  let pendingDuration: number | null = null;
  let pendingLiveRange: { start: number; end: number } | null = null;
  let unobserveManaged: (() => void) | null = null;
  /** The element's remote playback flag before the managed path set it; null when it did not. */
  let remotePlaybackBefore: boolean | null = null;

  // Every listener goes through these so detach can prove it removed them
  // all; "the player leaks listeners per navigation" starts with one stray
  // addEventListener.
  const tracked: Array<{ target: EventTarget; type: string; fn: EventListener }> = [];
  function listen(target: EventTarget, type: string, fn: EventListener): void {
    target.addEventListener(type, fn);
    tracked.push({ target, type, fn });
  }
  function unlistenAll(): void {
    for (const { target, type, fn } of tracked) {
      target.removeEventListener(type, fn);
    }
    tracked.length = 0;
  }

  function currentTime(): number {
    return element?.currentTime ?? 0;
  }

  function readyState(): ReadyState | 'detached' {
    return mediaSource?.readyState ?? 'detached';
  }

  function allIdle(): boolean {
    for (const { queue } of buffers.values()) {
      if (!queue.idle()) return false;
    }
    return true;
  }

  /**
   * Whether a duration or a live window can still apply to the current
   * MediaSource: it is open, or attached and waiting for sourceopen. A
   * manifest can parse before sourceopen, and a duration dropped then is
   * never sent again: the first init segment sets an unknown duration, which
   * Chrome reports as Infinity for the whole session.
   */
  function accepting(): boolean {
    if (mediaSource === null) return false;
    return mediaSource.readyState === 'open' || !opened;
  }

  /** A duration assignment throws while any buffer updates; it runs at a quiet point. */
  function runDeferredGlobalOps(): void {
    if (mediaSource === null || mediaSource.readyState !== 'open' || !allIdle()) return;
    if (pendingDuration !== null) {
      const seconds = pendingDuration;
      pendingDuration = null;
      try {
        mediaSource.duration = seconds;
      } catch {
        // The source closed between the check and the assignment; absorbed
        // by the sourceclose fact.
      }
    }
    if (pendingLiveRange !== null) {
      const { start, end } = pendingLiveRange;
      pendingLiveRange = null;
      // Only meaningful with an infinite duration; the seekable attribute
      // then reports this window instead of [0, buffered end], so native
      // controls scrub the DVR span and clamp seeks into it.
      const source = mediaSource as MediaSource & {
        setLiveSeekableRange?: (start: number, end: number) => void;
      };
      if (typeof source.setLiveSeekableRange === 'function' && end > start && start >= 0) {
        try {
          source.setLiveSeekableRange(start, end);
        } catch {
          // Closed between the check and the call, or a browser without
          // the method behind a feature flag; the next window retries.
        }
      }
    }
  }

  function onQuota(sbId: SbId, attempt: number): void {
    absorb({ type: 'QUOTA_EXCEEDED', sbId });
    const entry = buffers.get(sbId);
    if (entry === undefined) return;
    // A pass that frees nothing (playhead at 0, no back-buffer yet) would
    // leave the parked append waiting forever; skip forward to the first
    // pass with something to remove.
    let effective = attempt;
    let plan = evictor.plan(entry.sb, currentTime(), effective);
    while (plan !== null && plan.length === 0) {
      effective += 1;
      plan = evictor.plan(entry.sb, currentTime(), effective);
    }
    if (plan === null) {
      // Escalation exhausted. Surface a fatal error instead of looping.
      entry.queue.abort();
      absorb({
        type: 'SOURCEBUFFER_ERROR',
        sbId,
        error: {
          category: 'media',
          code: 'MEDIA_QUOTA_EXCEEDED',
          fatal: true,
          recoverable: false,
          context: { attempts: attempt },
        },
      });
      return;
    }
    // Front of the queue, ahead of the failed append, in plan order.
    for (let i = plan.length - 1; i >= 0; i -= 1) {
      const range = plan[i];
      if (range === undefined) continue;
      entry.queue.enqueueFront({ op: 'remove', start: range.start, end: range.end });
    }
  }

  function createQueue(sbId: SbId, sb: SourceBuffer): AppendQueue {
    return createAppendQueue(sbId, sb, {
      absorb: (fact) => absorb(withTypes(sbId, fact)),
      onQuota,
      onIdle: () => runDeferredGlobalOps(),
    });
  }

  /** The codec list of a content type, lowercase, for comparing two types. */
  function codecsOf(type: string): string {
    const match = /codecs\s*=\s*"?([^";]*)/i.exec(type);
    return (match?.[1] ?? '').toLowerCase().replace(/\s+/g, '');
  }

  /** A failed append names the declared and the probed type when they differ. */
  function withTypes(sbId: SbId, fact: Fact): Fact {
    if (fact.type !== 'SOURCEBUFFER_ERROR' || fact.error.code !== 'MEDIA_APPEND_FAILED')
      return fact;
    const known = types.get(sbId);
    if (known?.probed == null || codecsOf(known.probed) === codecsOf(known.declared)) return fact;
    const context = {
      ...fact.error.context,
      declaredType: known.declared,
      probedType: known.probed,
    };
    return { ...fact, error: { ...fact.error, context } };
  }

  function trimAllBackBuffers(): void {
    // ManagedMediaSource said streaming can stop; give memory back rather
    // than waiting for quota pressure.
    for (const [, entry] of buffers) {
      const plan = evictor.plan(entry.sb, currentTime(), 1);
      if (plan === null) continue;
      for (const range of plan) {
        entry.queue.enqueue({ op: 'remove', start: range.start, end: range.end });
      }
    }
  }

  /** Appends one `<source>` child and answers it. */
  function sourceElement(el: HTMLMediaElement, src: string, type: string): HTMLSourceElement {
    const node = el.ownerDocument.createElement('source');
    node.src = src;
    node.type = type;
    el.append(node);
    return node;
  }

  function attach(el: HTMLMediaElement, options_: AttachOptions = {}): void {
    if (element !== null) {
      throw Object.assign(new Error('already attached'), {
        category: 'config',
        code: 'CONFIG_ELEMENT_OCCUPIED',
      });
    }
    if (el.getAttribute('src') !== null || el.querySelector('source') !== null) {
      // Silent takeover of an occupied element produces unreproducible
      // races with the browser's resource selection; refuse explicitly.
      throw Object.assign(new Error('element already has a source'), {
        category: 'config',
        code: 'CONFIG_ELEMENT_OCCUPIED',
      });
    }

    // Reset the resource selection algorithm so MSE attachment cannot race
    // a previous load.
    el.removeAttribute('src');
    // A `<track>` takes no part in the selection. The text sinks and the page
    // still use theirs: a reset attaches again with the tracks in place.
    for (const child of [...el.childNodes]) {
      if (child.nodeName !== 'TRACK') el.removeChild(child);
    }
    el.load();

    const airplay = options_.airplay;
    attachOptions = options_;
    const Managed = options.preferManaged === false ? undefined : managedMediaSource();
    managed = Managed !== undefined;
    const ms: MediaSource = Managed !== undefined ? new Managed() : new MediaSource();
    element = el;
    mediaSource = ms;
    opened = false;

    listen(ms, 'sourceopen', () => {
      // On the AirPlay path the URL stays live until detach: leaving an
      // AirPlay target sends the element back to the first `<source>`, and
      // a revoked URL would have nothing to go back to.
      if (objectUrl !== null && sourceNodes.length === 0) {
        // Revoke at sourceopen, not detach. Waiting until detach leaks the
        // MediaSource for the lifetime of the page in shipped code.
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
        liveObjectUrls -= 1;
      }
      opened = true;
      absorb({ type: 'MEDIASOURCE_OPEN' });
      // A duration or a live window decided before the source opened, applied
      // while no buffer exists to be busy: after the held appends, the first
      // init segment would set an unknown duration first.
      runDeferredGlobalOps();
      // Create requests that arrived while the source was still opening: a
      // load right after a reset can parse its manifest before sourceopen.
      for (const effect of pendingCreates.splice(0)) createSourceBuffer(effect);
    });
    listen(ms, 'sourceclose', () => {
      absorb({ type: 'MEDIASOURCE_CLOSED' });
    });
    if (managed) {
      unobserveManaged = evictor.observeManaged(ms, trimAllBackBuffers);
      // Safari opens a ManagedMediaSource only with remote playback
      // disabled or with an AirPlay source alternative. With an
      // alternative the flag would take the AirPlay target away again.
      if (airplay === undefined) {
        remotePlaybackBefore = el.disableRemotePlayback;
        el.disableRemotePlayback = true;
      }
    }

    if (airplay !== undefined) {
      // The browser reads the list top to bottom: it plays the
      // MediaSource, and hands the second URL to an AirPlay target. A
      // MediaSource reaches a `<source>` as an object URL only, because
      // `srcObject` is a property of the element, not of the child.
      objectUrl = URL.createObjectURL(ms);
      liveObjectUrls += 1;
      sourceNodes = [
        sourceElement(el, objectUrl, 'video/mp4'),
        sourceElement(el, airplay.url, airplay.type ?? 'application/x-mpegURL'),
      ];
      // Resource selection ran on an empty element above; run it again now
      // that the children are there.
      el.load();
    } else {
      let useSrcObject = options.attachMode !== 'object-url' && 'srcObject' in el;
      if (useSrcObject) {
        try {
          el.srcObject = ms as unknown as MediaProvider;
          useSrcObject = el.srcObject === (ms as unknown as MediaProvider);
        } catch {
          useSrcObject = false;
        }
      }
      if (!useSrcObject) {
        objectUrl = URL.createObjectURL(ms);
        liveObjectUrls += 1;
        el.src = objectUrl;
      }
    }

    absorb({ type: 'ELEMENT_ATTACHED', element: el });
  }

  function detach(): void {
    if (element === null && mediaSource === null) return;
    const el = element;
    const ms = mediaSource;

    for (const [, entry] of buffers) {
      if (ms !== null && ms.readyState === 'open') {
        entry.queue.abort();
      }
      entry.queue.destroy();
      if (ms !== null && ms.readyState === 'open') {
        try {
          ms.removeSourceBuffer(entry.sb);
        } catch {
          // Already detached from the MediaSource; nothing to remove.
        }
      }
    }
    buffers.clear();
    deferred.clear();
    heldAppends.clear();
    types.clear();
    pendingCreates.length = 0;

    if (ms !== null && ms.readyState === 'open') {
      try {
        ms.endOfStream();
      } catch {
        // A buffer race can close the source first; the goal is reached.
      }
    }

    unobserveManaged?.();
    unobserveManaged = null;
    unlistenAll();

    if (el !== null) {
      // The children go first: the occupancy check refuses an element that
      // still has a `<source>`, so leaving them would refuse the next attach.
      for (const node of sourceNodes) node.remove();
      sourceNodes = [];
      // The next source may be one an AirPlay target can play; a flag left
      // set would take the target away from it.
      if (remotePlaybackBefore !== null) el.disableRemotePlayback = remotePlaybackBefore;
      if ('srcObject' in el) el.srcObject = null;
      el.removeAttribute('src');
      if (objectUrl !== null) {
        // Either sourceopen never fired (an attach aborted early), or the
        // AirPlay path held the URL for the session. Do not leak it.
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
        liveObjectUrls -= 1;
      }
      el.load();
    }

    element = null;
    mediaSource = null;
    managed = false;
    remotePlaybackBefore = null;
    attachOptions = undefined;
    pendingDuration = null;
    pendingLiveRange = null;
  }

  /** Adds the SourceBuffer, reporting creation or a clean codec error. */
  function open(sbId: SbId, type: string): boolean {
    const ms = mediaSource;
    if (ms === null) return false;
    try {
      // `type` is the full content type, e.g. 'video/mp4; codecs="avc1.42c01e"'.
      const sb = ms.addSourceBuffer(type);
      types.set(sbId, { declared: type, probed: null });
      const queue = createQueue(sbId, sb);
      buffers.set(sbId, { sb, queue });
      // Bytes that arrived while this buffer was opening go in first, in
      // arrival order, ahead of anything the new fact schedules.
      for (const data of heldAppends.get(sbId) ?? []) queue.enqueue({ op: 'append', data });
      heldAppends.delete(sbId);
      absorb({ type: 'SOURCEBUFFER_CREATED', sbId, codecs: type });
      return true;
    } catch (err) {
      // A bogus codec string surfaces as a MatteboxError fact, never as a
      // DOMException escaping into user code.
      heldAppends.delete(sbId);
      absorb({
        type: 'SOURCEBUFFER_ERROR',
        sbId,
        error: {
          category: 'media',
          code: 'MEDIA_CODEC_UNSUPPORTED',
          fatal: false,
          recoverable: false,
          context: { codecs: type, message: String(err) },
        },
      });
      return false;
    }
  }

  /**
   * Hands bytes to the buffer's queue, first opening a deferred buffer with
   * the type the probe reads from them, or with the bare type when the probe
   * reads nothing, which is what an unprobed composition does from the
   * start. Bytes whose buffer is still waiting for sourceopen are held until
   * it opens. Bytes for a buffer that was never requested are dropped.
   */
  function enqueueAppend(sbId: SbId, data: ArrayBuffer, group?: true): void {
    // The probe reads init segments only; a media segment answers null.
    const probed = options.inferType?.(new Uint8Array(data)) ?? null;
    const known = types.get(sbId);
    if (probed !== null && known !== undefined) types.set(sbId, { ...known, probed });
    const bare = deferred.get(sbId);
    if (bare !== undefined && !buffers.has(sbId)) {
      deferred.delete(sbId);
      const type = probed ?? bare;
      if (!open(sbId, type)) return;
    }
    if (!buffers.has(sbId) && pendingCreates.some((create) => create.sbId === sbId)) {
      // A reload fetches the init segment in the same tick as the buffer
      // request, and the fresh MediaSource may not have opened yet.
      // Dropping these bytes costs a refetch of the same init.
      const held = heldAppends.get(sbId);
      if (held === undefined) heldAppends.set(sbId, [data]);
      else held.push(data);
      return;
    }
    buffers.get(sbId)?.queue.enqueue({ op: 'append', data, ...(group ? { group } : {}) });
  }

  function registerHandlers(runner: EffectRunner): void {
    createSourceBuffer = (effect) => {
      const ms = mediaSource;
      if (ms !== null && !opened) {
        // Attached, sourceopen not handled yet: the request waits for it.
        // The source reads open before the event is dispatched. A buffer
        // opened in that gap takes its init segment before the duration
        // applies. The element then has an unknown duration and nothing
        // seekable at its metadata, and drops the seek to a start position.
        pendingCreates.push(effect);
        return;
      }
      if (ms === null || ms.readyState !== 'open') {
        heldAppends.delete(effect.sbId);
        absorb({
          type: 'SOURCEBUFFER_ERROR',
          sbId: effect.sbId,
          error: {
            category: 'media',
            code: 'MEDIA_SOURCE_CLOSED',
            fatal: false,
            recoverable: true,
            context: { readyState: readyState() },
          },
        });
        return;
      }
      if (buffers.has(effect.sbId) || deferred.has(effect.sbId)) {
        // Already created or awaiting its first bytes; a duplicate request
        // is absorbed, not doubled.
        return;
      }
      if (options.inferType !== undefined && !declaresCodecs(effect.codecs)) {
        // Chrome refuses a bare `video/mp4`; the first segment says what
        // it holds. The buffer opens on that append, typed from the bytes.
        deferred.set(effect.sbId, effect.codecs);
        // Bytes held while the source opened are that first segment.
        const held = heldAppends.get(effect.sbId);
        heldAppends.delete(effect.sbId);
        for (const data of held ?? []) enqueueAppend(effect.sbId, data);
        return;
      }
      open(effect.sbId, effect.codecs);
      return;
    };
    runner.register('createSourceBuffer', (effect) => {
      createSourceBuffer(effect);
      return undefined;
    });

    runner.register('resetSource', () => {
      // UNLOAD: the source and its buffers go, and the element gets a fresh
      // MediaSource so the next load starts from nothing, on a reset
      // element (currentTime 0, no ranges). A failed I-frame track takes
      // the same way out of the element's error state, which no buffer
      // operation leaves.
      const el = element;
      if (el === null) return undefined;
      const held = attachOptions;
      detach();
      attach(el, held);
      return undefined;
    });

    // Bytes arrive in their final form: the transform pipeline ran before
    // the SEGMENT_LOADED fact, so every buffer operation reaches the queue
    // synchronously and in the order the reducer emitted it.
    runner.register('append', (effect) => {
      enqueueAppend(effect.sbId, effect.data, effect.group);
      return undefined;
    });

    runner.register('remove', (effect) => {
      const entry = buffers.get(effect.sbId);
      if (entry === undefined) return undefined;
      const clamped = evictor.clamp(entry.sb, effect.start, effect.end, currentTime());
      if (clamped === null) return undefined;
      entry.queue.enqueue({ op: 'remove', start: clamped.start, end: clamped.end });
      // The seek goes through the queue, because the removal waits there
      // behind an append in progress. To the position the element has
      // then: a seek the page wrote since is the one that starts again.
      if (effect.restart) {
        entry.queue.enqueue({
          op: 'run',
          run: () => {
            if (element !== null) element.currentTime = currentTime();
          },
        });
      }
      return undefined;
    });

    runner.register('changeType', (effect) => {
      buffers.get(effect.sbId)?.queue.enqueue({ op: 'changeType', type: effect.codecs });
      const known = types.get(effect.sbId);
      if (known !== undefined) types.set(effect.sbId, { declared: effect.codecs, probed: null });
      return undefined;
    });

    runner.register('setTimestampOffset', (effect) => {
      buffers.get(effect.sbId)?.queue.enqueue({ op: 'setTimestampOffset', offset: effect.offset });
      return undefined;
    });

    runner.register('endOfStream', (effect) => {
      // The reducer ends the stream on the ranges of the last updateend,
      // and an operation in a queue changes them. A flush queued before
      // this effect would end the stream on an empty buffer, and the end
      // sets the duration to the highest buffered end, 0 then (W3C Media
      // Source Extensions, end of stream algorithm). So the request is
      // not kept: the reducer decides again at that operation's updateend.
      // A closed or ended source needs no end either.
      if (mediaSource === null || mediaSource.readyState !== 'open' || !allIdle()) {
        return undefined;
      }
      try {
        if (effect.reason === undefined) mediaSource.endOfStream();
        else mediaSource.endOfStream(effect.reason);
      } catch {
        // The source closed between the check and the call; absorbed by
        // the sourceclose fact.
      }
      return undefined;
    });

    runner.register('setDuration', (effect) => {
      if (!accepting()) return undefined;
      pendingDuration = effect.seconds;
      runDeferredGlobalOps();
      return undefined;
    });

    runner.register('setLiveSeekableRange', (effect) => {
      if (!accepting()) return undefined;
      pendingLiveRange = { start: effect.start, end: effect.end };
      runDeferredGlobalOps();
      return undefined;
    });
  }

  return {
    attach,
    detach,
    registerHandlers,
    isManaged: () => managed,
    readyState,
    buffered(sbId) {
      const entry = buffers.get(sbId);
      if (entry === undefined) return [];
      const out: Array<{ start: number; end: number }> = [];
      try {
        const { buffered } = entry.sb;
        for (let i = 0; i < buffered.length; i += 1) {
          out.push({ start: buffered.start(i), end: buffered.end(i) });
        }
      } catch {
        // W3C MSE 2 §SourceBuffer.buffered throws InvalidStateError once the
        // buffer has been removed from its parent media source, which a
        // media element error does behind the controller's back. There are
        // no ranges left to report, and a DOMException never escapes into
        // caller code.
        return [];
      }
      return out;
    },
    diagnostics() {
      return {
        liveObjectUrls,
        liveListeners: tracked.length,
        sourceBuffers: buffers.size,
      };
    },
  };
}
