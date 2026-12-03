import type { Fact, Message } from '../../../src/index.js';
import type { KernelBus } from '../../../src/kernel/bus.js';
import { createBus } from '../../../src/kernel/bus.js';
import type { EffectRunner } from '../../../src/kernel/effects.js';
import { createEffectRunner } from '../../../src/kernel/effects.js';
import type { MseController, MseControllerOptions } from '../../../src/kernel/mse.js';
import { createMseController } from '../../../src/kernel/mse.js';
import { createReducer, initialState } from '../../../src/kernel/reducer.js';

export const VIDEO_BASE = 'video/mp4; codecs="avc1.42c01e"';
export const VIDEO_MAIN = 'video/mp4; codecs="avc1.4d401e"';
export const VIDEO_VP9 = 'video/mp4; codecs="vp09.00.30.08"';
export const VIDEO_AV1 = 'video/mp4; codecs="av01.0.04M.08"';
export const AUDIO_AAC = 'audio/mp4; codecs="mp4a.40.2"';

export interface VideoProfile {
  readonly label: string;
  readonly type: string;
  readonly init: string;
  readonly seg: string;
  /** changeType partner: a different codec the same buffer switches to. */
  readonly altType: string;
  readonly altInit: string;
  readonly altSeg: string;
}

const H264_PROFILE: VideoProfile = {
  label: 'h264',
  type: VIDEO_BASE,
  init: 'init-v-base.mp4',
  seg: 'seg-v-base-1.m4s',
  altType: VIDEO_MAIN,
  altInit: 'init-v-main.mp4',
  altSeg: 'seg-v-main-1.m4s',
};

const VP9_PROFILE: VideoProfile = {
  label: 'vp9',
  type: VIDEO_VP9,
  init: 'init-v-vp9.mp4',
  seg: 'seg-v-vp9-1.m4s',
  altType: VIDEO_AV1,
  altInit: 'init-v-av1.mp4',
  altSeg: 'seg-v-av1-1.m4s',
};

/**
 * The first codec this browser's MSE accepts. Playwright's chromium ships
 * no H.264 decoder, so it exercises the suite through VP9 instead.
 */
export function pickVideoProfile(): VideoProfile | null {
  if (MediaSource.isTypeSupported(H264_PROFILE.type)) return H264_PROFILE;
  if (MediaSource.isTypeSupported(VP9_PROFILE.type)) return VP9_PROFILE;
  return null;
}

const fixtureCache = new Map<string, ArrayBuffer>();

/** Loads a binary fixture through the vitest browser server. */
export async function fixture(name: string): Promise<ArrayBuffer> {
  const cached = fixtureCache.get(name);
  if (cached !== undefined) return cached;
  const url = new URL(`../../fixtures/segments/${name}`, import.meta.url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`failed to load fixture ${name}: ${res.status}`);
  const bytes = await res.arrayBuffer();
  fixtureCache.set(name, bytes);
  return bytes;
}

/** Polls with the real clock. No fake timers in tier 3; real timing is the point. */
export async function waitFor(
  pred: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export interface Stack {
  readonly bus: KernelBus;
  readonly runner: EffectRunner;
  readonly controller: MseController;
  readonly el: HTMLVideoElement;
  facts(type: Message['type']): readonly Message[];
  hasFact(type: Fact['type']): boolean;
}

/** A real bus + runner + mse controller wired the way the facade will wire them. */
export function createStack(options: Partial<MseControllerOptions> = {}): Stack {
  const bus = createBus({ reducer: createReducer(), initial: initialState(), traceCapacity: 500 });
  const runner = createEffectRunner();
  const controller = createMseController({ absorb: (fact) => bus.absorb(fact), ...options });
  controller.registerHandlers(runner);
  runner.register('emit', (effect) => {
    bus.emitEvent(effect.event, effect.payload);
    return undefined;
  });
  bus.setEffectSink((effects) => runner.run(effects));

  const el = document.createElement('video');
  el.muted = true;

  return {
    bus,
    runner,
    controller,
    el,
    facts(type) {
      return bus
        .trace()
        .map((entry) => entry.msg)
        .filter((msg) => msg.type === type);
    },
    hasFact(type) {
      return bus.trace().some((entry) => entry.msg.type === type);
    },
  };
}

export async function attachAndOpen(stack: Stack): Promise<void> {
  stack.controller.attach(stack.el);
  await waitFor(() => stack.controller.readyState() === 'open', 'sourceopen');
}

export async function createBufferAndWait(stack: Stack, sbId: string, type: string): Promise<void> {
  stack.runner.run([{ kind: 'createSourceBuffer', sbId, codecs: type }]);
  await waitFor(
    () => stack.hasFact('SOURCEBUFFER_CREATED') || stack.hasFact('SOURCEBUFFER_ERROR'),
    `source buffer for ${type}`,
  );
}

/**
 * A one-segment fMP4 HLS presentation served from memory over the committed
 * fixture segments. `fetchImpl` answers the two playlists at `origin` and
 * passes everything else to the network, so an engine can load and play
 * without the generated E2E corpus. With `iframes`, the body of an I-frame
 * playlist, the multivariant playlist also lists an I-frame stream.
 */
export function inMemoryHls(profile: VideoProfile, origin: string, iframes?: string) {
  const segment = (name: string) =>
    new URL(`../../fixtures/segments/${name}`, import.meta.url).href;
  const codecs = /codecs="([^"]+)"/.exec(profile.type)?.[1] ?? 'avc1.42E01E';
  const master = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=500000,CODECS="${codecs}",RESOLUTION=320x180
media.m3u8
${
  iframes === undefined
    ? ''
    : `#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=50000,CODECS="${codecs}",RESOLUTION=320x180,URI="iframes.m3u8"\n`
}`;
  const media = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="${segment(profile.init)}"
#EXTINF:4.0,
${segment(profile.seg)}
#EXT-X-ENDLIST
`;
  const playlist = (body: string) =>
    Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
      }),
    );
  return {
    url: `${origin}/master.m3u8`,
    fetchImpl(url: string, init: RequestInit): Promise<Response> {
      if (url === `${origin}/master.m3u8`) return playlist(master);
      if (url === `${origin}/media.m3u8`) return playlist(media);
      if (url === `${origin}/iframes.m3u8` && iframes !== undefined) return playlist(iframes);
      return fetch(url, init);
    },
  };
}
