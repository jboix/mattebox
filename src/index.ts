/**
 * Mattebox: a modular adaptive-streaming engine for HLS and DASH.
 * The public entry: the mattebox() factory composes the kernel with the
 * caller's stages; mattebox.from() finds an engine from its element. One
 * name for both, so the ESM import and the CDN global read the same.
 */

import { createBus } from './kernel/bus.js';
import type { HookRegistry } from './kernel/context.js';
import { dryRun } from './kernel/dry-run.js';
import { createEffectRunner } from './kernel/effects.js';
import { createLifecycle } from './kernel/lifecycle.js';
import { compose } from './kernel/loader.js';
import { cueFormat, normalizeMimeType } from './kernel/mime.js';
import { createMseController, decodable } from './kernel/mse.js';
import { createSegmentPreparer } from './kernel/prepare.js';
import { findTrackSite, isTrick } from './kernel/presentation.js';
import { createReducer, initialState, resolveConfig } from './kernel/reducer.js';
import {
  activeAudio,
  availableGroups,
  createArbiter,
  exclusionsOf,
} from './kernel/rendition-select.js';
import { createMseSink } from './kernel/sinks/mse-sink.js';
import type { CueSink } from './kernel/sinks/text-track-sink.js';
import { createTrackRegistry } from './kernel/track-registry.js';
import { createTransport } from './kernel/transport.js';
import type { MatteboxBase, MatteboxOptions } from './types/facade.js';
import type { ContentType, Rendition } from './types/ir.js';
import type { KernelConfig, TracedError } from './types/kernel.js';
import type { LoadSeed } from './types/messages.js';

// Track labels from the standard characteristic tags, for a player's menus.
export {
  isAudioDescription,
  isEnhancedSpeech,
  isOriginal,
  isSdh,
  videoKind,
} from './kernel/characteristics.js';
// Diagnosability is a project goal: the trace tooling is public API. A
// production trace replays into a fresh reducer as a regression test.
export { createReducer, initialState, resolveConfig } from './kernel/reducer.js';
// The kernel's default answer to entanglement #2; the abr stage consumes it.
export { canSwitchTo } from './kernel/rendition-select.js';
export { exportTrace, replay } from './kernel/trace.js';

export type * from './types/error.js';
export type * from './types/facade.js';
export type * from './types/ir.js';
export type * from './types/kernel.js';
export type * from './types/messages.js';
export type * from './types/metadata.js';
export type * from './types/quality.js';
export type * from './types/sink.js';
export type * from './types/stage.js';

/**
 * Namespaces contributed by stages. Empty here on purpose: a stage's module
 * augments this interface (declaration merging) so that, for example,
 * `engine.live` is typed exactly when `hls-live` or `dash-live` is loaded.
 * Without the merge the property does not exist, matching the runtime, where
 * an absent stage leaves no stub behind.
 */
// biome-ignore lint/suspicious/noEmptyInterface: the declaration-merging target for stage namespaces
export interface MatteboxNamespaces {}

/**
 * The engine facade. Namespace members are optional because presence
 * depends on the loaded stages; `'live' in engine` is the feature test.
 */
export type Mattebox = MatteboxBase & Partial<MatteboxNamespaces>;

const registry = new WeakMap<HTMLMediaElement, Mattebox>();

/** Creates an engine. The element is supplied later via `attach`. */
/**
 * A page-relative URL made absolute, as the IR stores URLs and parsers
 * resolve against the manifest URL. Without a document base (tests,
 * workers) the URL stands as given.
 */
function absolutize(url: string): string {
  try {
    return new URL(url, globalThis.location?.href).href;
  } catch {
    return url;
  }
}

export function mattebox(options: MatteboxOptions): Mattebox {
  const composition = compose(options.stages ?? []);
  const config: Partial<KernelConfig> = { ...options.config };
  const cfg = resolveConfig(config);

  const bus = createBus({
    reducer: createReducer([], config),
    initial: initialState(config),
    traceCapacity: cfg.traceCapacity,
  });
  const runner = createEffectRunner({ onEvent: (event, payload) => bus.emitEvent(event, payload) });
  bus.setEffectSink((effects) => runner.run(effects));

  const mse = createMseController({
    absorb: (fact) => bus.absorb(fact),
    backBufferSeconds: cfg.backBufferSeconds,
    // A codec-less rendition's buffer is typed from its first segment,
    // when a stage registered a probe; without one the bare type is tried.
    inferType: (bytes) => hooks.typeProbe?.(bytes) ?? null,
  });
  mse.registerHandlers(runner);

  // Media bytes reach the reducer prepared: through the registerTransform
  // steps (the deliver effect runs the same steps for cue bytes) and past
  // the time probe, so the reducer settles an epoch's offset before it
  // emits the append. A composition with neither forwards the fact as is.
  const prepare = createSegmentPreparer({
    transforms: () => bus.transforms(),
    timeProbe: () => hooks.timeProbe ?? null,
    inflight: (token) => bus.getState().scheduling.inflight.get(token),
    absorb: (fact) => bus.absorb(fact),
  });
  const transport = createTransport({
    absorb: prepare,
    inflight: (token) => bus.getState().scheduling.inflight.get(token),
    split: () => hooks.chunkSplitter ?? null,
    // A media Content-Type on the manifest response that no adapter parses
    // (an mp3, a progressive mp4) is refused before the body downloads.
    // Anything else, including octet-stream, downloads and is sniffed.
    acceptManifestType: (contentType) => {
      const type = normalizeMimeType(contentType);
      return !(type.startsWith('audio/') || type.startsWith('video/')) || accepts(type);
    },
    ...(options.transport?.retry !== undefined ? { retry: options.transport.retry } : {}),
    ...(options.transport?.fetchImpl !== undefined
      ? { fetchImpl: options.transport.fetchImpl }
      : {}),
  });
  transport.registerHandlers(runner);
  for (const hook of options.transport?.requestHooks ?? []) transport.addRequestHook(hook);
  for (const hook of options.transport?.responseHooks ?? []) transport.addResponseHook(hook);

  runner.register('emit', (effect) => {
    bus.emitEvent(effect.event, effect.payload);
    return undefined;
  });
  runner.register('schedule', (effect) => {
    const id = setTimeout(() => {
      runner.forget(effect.token);
      // Ticks carry the wall time of their firing: the one clock input a
      // pure slice can loop itself.
      const msg =
        effect.then.type === 'TICK'
          ? { ...effect.then, wallClock: Date.now() / 1000 }
          : effect.then;
      bus.route(msg);
    }, effect.delayMs);
    return () => clearTimeout(id);
  });
  runner.register('seekElement', (effect) => {
    const el = lifecycle.element();
    if (el !== null) el.currentTime = effect.to;
    return undefined;
  });
  // Cue sinks arrive from stages as factories; the kernel instantiates one
  // per content type at first use, against the attached element, so the
  // emitCues, deliver, and clearCues effects have a live target. Cleared on
  // detach with the element.
  const cueSinks = new Map<ContentType, CueSink<'text' | 'metadata'>>();
  function cueSinkFor(contentType: ContentType): CueSink<'text' | 'metadata'> | null {
    const existing = cueSinks.get(contentType);
    if (existing !== undefined) return existing;
    const el = lifecycle.element();
    if (el === null) return null;
    const factory = bus.sinkFor(contentType);
    if (factory === undefined) return null;
    const sink = factory({ element: el }) as unknown as CueSink<'text' | 'metadata'>;
    cueSinks.set(contentType, sink);
    return sink;
  }

  function contentTypeOfTrack(trackId: string): ContentType | null {
    return findTrackSite(bus.getState().presentation, trackId)?.track.contentType ?? null;
  }

  runner.register('emitCues', (effect) => {
    const contentType = contentTypeOfTrack(effect.trackId);
    if (contentType !== 'text' && contentType !== 'metadata') return undefined;
    cueSinkFor(contentType)?.handleEmitCues(effect.trackId, effect.cues);
    return undefined;
  });

  // Byte delivery for cue pipelines: transforms in declared order, then the
  // sink parses and answers with effects. A per-engine chain keeps segment
  // order even when a transform is asynchronous.
  let deliverChain: Promise<void> = Promise.resolve();
  runner.register('deliver', (effect) => {
    const sink = cueSinkFor(effect.contentType);
    if (sink === null) return undefined;
    deliverChain = deliverChain
      .then(async () => {
        let data: Uint8Array = new Uint8Array(effect.data);
        for (const step of bus.transforms()) {
          data = new Uint8Array(await step.transform(data, effect.meta));
        }
        const bytes =
          data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
            ? (data.buffer as ArrayBuffer)
            : (data.slice().buffer as ArrayBuffer);
        const produced = sink.accept(effect.trackId, bytes, effect.meta);
        if (produced.length > 0) runner.run(produced);
      })
      .catch(() => {
        // A cue pipeline degrades; playback is untouched.
        bus.emitEvent('error', {
          category: 'media',
          code: 'MEDIA_CONTAINER_INVALID',
          fatal: false,
          recoverable: false,
          trackId: effect.trackId,
        });
      });
    return undefined;
  });

  runner.register('clearCues', (effect) => {
    for (const sink of cueSinks.values()) {
      sink.clear(effect.trackId, effect.start, effect.end);
    }
    return undefined;
  });

  // The kernel owns the media sinks; stages own text and metadata.
  const sinkInstances = new Map<ContentType, object>();
  for (const contentType of ['video', 'audio'] as const) {
    const sink = createMseSink(contentType, { buffered: (sbId) => mse.buffered(sbId) });
    sinkInstances.set(contentType, sink);
    bus.registerSink(contentType, () => sink);
  }
  for (const capability of composition.capabilities) {
    bus.registerCapability(capability);
  }

  const tracks = createTrackRegistry({
    getState: () => bus.getState(),
    dispatch: (cmd) => bus.dispatch(cmd),
    emitEvent: (event, payload) => bus.emitEvent(event, payload),
    hasSink: (contentType) => bus.sinkFor(contentType) !== undefined,
    plays: (contentType, format) =>
      bus
        .capabilities()
        .some(
          (c) =>
            typeof c !== 'string' &&
            c.contentType === contentType &&
            cueFormat(c.mimeType, c.codecs) === format,
        ),
  });

  const arbiter = createArbiter();
  // Its own memo, so reading the offer never evicts the arbitration.
  const offerArbiter = createArbiter();
  // Shared with the stage contexts: the abr stage sets `abr` at install and
  // the reducer reads it live through this object.
  const hooks: HookRegistry = { manifestTypes: composition.manifestTypes, decodable };
  let lastError: TracedError | null = null;
  /** What each deep preload started from, by URL, for the load that follows it. */
  const seeds = new Map<string, { readonly seed: LoadSeed; readonly expires: number }>();

  function accepts(mimeType: string): boolean {
    return composition.manifestTypes.has(normalizeMimeType(mimeType));
  }

  function activeVideoRenditions(): readonly Rendition[] {
    const state = bus.getState();
    if (state.presentation === null) return [];
    // During a scan or a scrub, the track the I-frame track stands in for.
    const activeId = state.tracks.behindTrick ?? state.tracks.active.get('video');
    for (const period of state.presentation.periods) {
      for (const track of period.tracks) {
        if (track.contentType !== 'video' || isTrick(track)) continue;
        if (activeId === undefined || track.id === activeId) return track.renditions;
      }
    }
    return [];
  }

  /**
   * The arbitration, or with `offer`, the same without the numeric caps and
   * the pin: what a viewer may pick from. A cap is a preference a pin may
   * go past; an exclusion (codecs, ids, HDR) is what cannot play.
   */
  function arbitrated(offer?: boolean) {
    const state = bus.getState();
    const audio = activeAudio(state);
    const constraints = offer ? exclusionsOf(state.quality.constraints) : state.quality.constraints;
    return (offer ? offerArbiter : arbiter).run(
      {
        renditions: activeVideoRenditions(),
        constraints,
        pinned: offer ? null : state.quality.pinned,
        current: state.quality.active,
        couplings: state.presentation?.couplings ?? [],
        activeTracks: state.tracks.active,
        availableGroups: availableGroups(state),
        ...(audio !== undefined ? { audio } : {}),
        telemetry: {
          throughputEwma: state.stats.throughputEwma,
          throughputFastEwma: state.stats.throughputFastEwma,
          current: state.quality.active,
          currentTime: state.playback.currentTime,
        },
      },
      // The active rendition picks among variants that differ by audio group.
      `${state.quality.version}:${state.quality.active}`,
    );
  }

  const facadeTarget: Record<string, unknown> = {};

  // The element's own error (a decoder that gave up, a source the browser
  // rejects) is reported as a fatal engine error, never papered over by a
  // reload: a rebuilt pipeline restarts playback visibly, which is worse
  // than an honest error. In-place recovery (nudges, gap jumps, flushes,
  // skips, rendition exclusion) is the recovery stage's job and happens
  // before the decoder ever fails. One case goes on: an error while an
  // I-frame track shows. The reducer then rebuilds the media source on the
  // normal stream and reports the error as not fatal.
  const MEDIA_ERR = [
    '',
    'MEDIA_ERR_ABORTED',
    'MEDIA_ERR_NETWORK',
    'MEDIA_ERR_DECODE',
    'MEDIA_ERR_SRC_NOT_SUPPORTED',
  ];

  function onMediaError(el: HTMLMediaElement): void {
    const code = el.error?.code ?? 0;
    // An abort is the app's doing; an engine that already halted keeps its error.
    if (code === 1 || lastError !== null) return;
    // A fact, not only an event: the kernel moves to `error` and stops
    // fetching, where a report alone left every loop running.
    bus.absorb({
      type: 'MEDIA_ERROR',
      error: {
        category: 'media',
        code: code === 4 ? 'MEDIA_CODEC_UNSUPPORTED' : 'MEDIA_DECODE_ERROR',
        fatal: true,
        recoverable: false,
        context: { mediaError: MEDIA_ERR[code] ?? String(code), message: el.error?.message ?? '' },
      },
    });
  }

  const base: MatteboxBase = {
    get media() {
      return lifecycle.element();
    },
    quality: {
      get renditions() {
        return activeVideoRenditions();
      },
      get allowed() {
        const ids = arbitrated().result.allowed;
        return activeVideoRenditions().filter((r) => ids.includes(r.id));
      },
      get selectable() {
        const ids = arbitrated(true).result.allowed;
        return activeVideoRenditions().filter((r) => ids.includes(r.id));
      },
      get active() {
        const id = bus.getState().quality.active;
        return activeVideoRenditions().find((r) => r.id === id) ?? null;
      },
      get playing() {
        const state = bus.getState();
        const id = arbiter.playingAt(state.quality.appendLog, state.playback.currentTime);
        return activeVideoRenditions().find((r) => r.id === id) ?? null;
      },
      get pinned() {
        return bus.getState().quality.pinned;
      },
      get constraints() {
        return bus.getState().quality.constraints;
      },
      constrain(source, constraint) {
        bus.dispatch({ type: 'CONSTRAIN', source, constraint });
      },
      release(source) {
        bus.dispatch({ type: 'RELEASE_CONSTRAINT', source });
      },
      pin(renditionId, pinOptions) {
        bus.dispatch({
          type: 'PIN_RENDITION',
          renditionId,
          apply: pinOptions?.apply ?? 'soon',
        });
      },
      auto() {
        bus.dispatch({ type: 'RELEASE_PIN' });
      },
    },
    tracks,
    stats: {
      get throughput() {
        return bus.getState().stats.throughputEwma;
      },
      trace() {
        return bus.trace();
      },
      snapshot() {
        return bus.getState();
      },
    },
    get error() {
      return lastError;
    },
    async attach(el, attachOptions) {
      // async so a synchronous composition or occupancy error surfaces as
      // a rejection, matching the declared Promise contract.
      lifecycle.attach(el, attachOptions);
    },
    async detach() {
      lifecycle.detach();
    },
    load(url, loadOptions) {
      const absolute = absolutize(url);
      lastError = null;
      // A load replaces whatever is loaded, the way setting `src` does.
      const { phase } = bus.getState().lifecycle;
      if (phase !== 'idle' && phase !== 'attaching') bus.dispatch({ type: 'UNLOAD' });
      const kept = seeds.get(absolute);
      seeds.delete(absolute);
      // Stages that keep state per source, or reload it, learn its URL here.
      bus.emitEvent('lifecycle:loading', {
        url: absolute,
        ...(loadOptions?.mimeType !== undefined ? { mimeType: loadOptions.mimeType } : {}),
        ...(loadOptions?.start !== undefined ? { start: loadOptions.start } : {}),
      });
      bus.dispatch({
        type: 'LOAD',
        url: absolute,
        ...(loadOptions?.mimeType !== undefined ? { mimeType: loadOptions.mimeType } : {}),
        ...(loadOptions?.start !== undefined ? { start: loadOptions.start } : {}),
        ...(kept !== undefined && performance.now() < kept.expires ? { seed: kept.seed } : {}),
      });
    },
    async preload(url, loadOptions) {
      const absolute = absolutize(url);
      if (loadOptions?.mimeType !== undefined && !accepts(loadOptions.mimeType)) {
        throw Object.assign(new Error(`no protocol reads ${loadOptions.mimeType}`), {
          category: 'manifest',
          code: 'MANIFEST_UNSUPPORTED',
        });
      }
      const keepMs = (loadOptions?.keepSeconds ?? 30) * 1000;
      const element = lifecycle.element();
      const segments = loadOptions?.segments ?? 0;
      if (segments > 0 && element !== null) {
        const state = bus.getState();
        // What the first rendition choice reads: the estimate, and the
        // constraints that are not about this presentation's renditions.
        const seed: LoadSeed = {
          throughputEwma: state.stats.throughputEwma,
          throughputFastEwma: state.stats.throughputFastEwma,
          constraints: [...state.quality.constraints].filter(
            ([, constraint]) =>
              constraint.excludeIds === undefined && constraint.filter === undefined,
          ),
        };
        // The load of this URL starts from the same, while the bytes are kept.
        seeds.set(absolute, { seed, expires: performance.now() + keepMs });
        return dryRun(
          { slices: lifecycle.slices(), config, hooks, transport, element, seed },
          absolute,
          {
            ...(loadOptions?.mimeType !== undefined ? { mimeType: loadOptions.mimeType } : {}),
            ...(loadOptions?.start !== undefined ? { start: loadOptions.start } : {}),
            segments,
            keepMs,
          },
        );
      }
      const response = await transport.request(absolute, { method: 'GET' });
      if (!response.ok) {
        throw Object.assign(new Error(`preload ${absolute}: HTTP ${response.status}`), {
          category: 'network',
          code: 'NETWORK_HTTP_STATUS',
          status: response.status,
        });
      }
      transport.prime(absolute, await response.arrayBuffer(), response.headers, { keepMs });
    },
    unload() {
      bus.dispatch({ type: 'UNLOAD' });
    },
    suspend() {
      bus.dispatch({ type: 'SUSPEND' });
    },
    resume() {
      bus.dispatch({ type: 'RESUME' });
    },
    dispatch(cmd) {
      bus.dispatch(cmd);
    },
    capabilities() {
      return composition.capabilities.map((capability) =>
        typeof capability === 'string'
          ? capability
          : `${capability.contentType}:${cueFormat(capability.mimeType, capability.codecs)}`,
      );
    },
    accepts,
    on(event, fn) {
      return bus.on(event, fn);
    },
  };

  bus.on('error', (payload) => {
    const summary = payload as Partial<TracedError>;
    if (summary.fatal === true) {
      lastError = {
        category: summary.category ?? 'internal',
        code: summary.code ?? 'INTERNAL_ASSERTION',
        fatal: true,
        recoverable: summary.recoverable ?? false,
        ...(summary.context !== undefined ? { context: summary.context } : {}),
        trace: bus.trace(),
      };
      // A failed engine starts nothing new (the reducer drops those
      // effects). Requests and timers started before the failure go too,
      // so nothing keeps reaching the network after the error.
      if (bus.getState().lifecycle.phase === 'error') runner.cancelAll();
    }
  });

  // Copy descriptors, not values: Object.assign would evaluate every live
  // getter once and freeze the result.
  Object.defineProperties(facadeTarget, Object.getOwnPropertyDescriptors(base));
  const engine = facadeTarget as unknown as Mattebox;

  const lifecycle = createLifecycle({
    bus,
    mse,
    composition,
    facade: facadeTarget,
    config,
    hooks,
    addRequestHook: (hook) => transport.addRequestHook(hook),
    addResponseHook: (hook) => transport.addResponseHook(hook),
    request: (url, init) => transport.request(url, init),
    register: (el) => registry.set(el, engine),
    unregister: (el) => {
      registry.delete(el);
      // Nothing started before the detach may land after it: pending
      // timers and fetches go, and the cue sinks release their native
      // tracks (the element cannot drop a TextTrack, so they empty them).
      runner.cancelAll();
      for (const sink of cueSinks.values()) sink.dispose();
      cueSinks.clear();
    },
    onMediaError,
  });

  return engine;
}

/**
 * Static lookup from an element to its engine, backed by a WeakMap. The
 * element itself carries no added surface and garbage-collects normally.
 */
mattebox.from = (el: HTMLMediaElement): Mattebox | null => registry.get(el) ?? null;
