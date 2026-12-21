/**
 * An I-frame track that fails while it shows. The stream is the one-segment
 * VOD the other engine tests play (two seconds of video), with an I-frame
 * playlist beside it. Playback has to go on without the I-frame track, and
 * the same failure outside a scan or a scrub has to stay fatal.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mattebox } from '../../../src/index.js';
import hlsCmaf from '../../../src/protocols/hls-cmaf/index.js';
import trickPlay from '../../../src/stages/trick-play/index.js';
import type { TraceEntry } from '../../../src/types/kernel.js';
import { inMemoryHls, pickVideoProfile, waitFor } from './helpers.js';

const profile = pickVideoProfile();
const ORIGIN = 'https://trick.test';
const MISSING = `${ORIGIN}/missing.m4s`;

/** The URL of a committed fixture segment. */
const segment = (name: string) => new URL(`../../fixtures/segments/${name}`, import.meta.url).href;
const videoInit = () => segment(profile?.init ?? '');
const videoSegment = () => segment(profile?.seg ?? '');

interface Report {
  readonly code: string;
  readonly fatal: boolean;
  readonly recoverable: boolean;
  readonly trackId?: string;
  readonly status?: number | null;
}

/**
 * An I-frame playlist of one 2 s entry: an init segment and a resource.
 * The entry is the whole resource: a fragment the stage fits to its slot
 * by keeping its key frames.
 */
function iframes(init: string, resource: string): string {
  return `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-I-FRAMES-ONLY
#EXT-X-MAP:URI="${init}"
#EXTINF:2.0,
${resource}
#EXT-X-ENDLIST
`;
}

/** A time range list as plain spans. */
function spans(ranges: TimeRanges): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ranges.length; i += 1) {
    out.push({ start: ranges.start(i), end: ranges.end(i) });
  }
  return out;
}

/**
 * The last messages of a trace, each as its type, the ranges or the time it
 * carries, and its effects. The playhead's own reports are left out, and
 * messages that differ in their time alone are the last of them with a
 * count: a stalled element would fill the list with nothing else.
 */
function story(trace: readonly TraceEntry[]): string[] {
  const runs: Array<{ kind: string; time: string; count: number }> = [];
  for (const { msg, effects } of trace) {
    if (msg.type === 'TIME_UPDATE') continue;
    const parts: string[] = [msg.type];
    if ('ranges' in msg) parts.push(JSON.stringify(msg.ranges));
    for (const effect of effects) parts.push(effect.kind);
    const kind = parts.join(' ');
    let time = '';
    if ('to' in msg) time = ` at ${String(msg.to)}`;
    else if ('at' in msg) time = ` at ${String(msg.at)}`;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind && time !== '') {
      last.time = time;
      last.count += 1;
    } else {
      runs.push({ kind, time, count: 1 });
    }
  }
  return runs
    .slice(-40)
    .map(({ kind, time, count }) => `${kind}${time}${count > 1 ? ` (x${count})` : ''}`);
}

/** The sessions still attached. A test that fails leaves its own here. */
const attached = new Set<{ stop(): Promise<void> }>();

afterEach(async () => {
  // A failed test never reaches its stop. Its engine and its element would
  // stay attached under the tests that follow.
  for (const session of [...attached]) await session.stop();
});

/**
 * Loads the stream and waits for playback. With `hold`, the I-frame playlist
 * does not answer before that promise settles.
 */
async function start(playlist: string, hold?: Promise<void>) {
  if (profile === null) throw new Error('no video profile');
  const el = document.createElement('video');
  el.muted = true;
  document.body.appendChild(el);
  const source = inMemoryHls(profile, ORIGIN, playlist);
  const engine = mattebox({
    stages: [hlsCmaf(), trickPlay()],
    transport: {
      fetchImpl: async (url: string, init: RequestInit) => {
        if (url === MISSING) return new Response(null, { status: 404 });
        if (url === `${ORIGIN}/iframes.m3u8`) await hold;
        return source.fetchImpl(url, init);
      },
    },
    config: { traceCapacity: 2000 },
  });
  const reports: Report[] = [];
  engine.on('error', (payload) => reports.push(payload as Report));
  await engine.attach(el);
  // The stage adds its API when the element is attached.
  const trick = engine.trick;
  if (trick === undefined) throw new Error('no trick-play stage');
  engine.load(source.url);
  void el.play().catch(() => undefined);
  const video = () => engine.stats.snapshot().tracks.active.get('video');
  /** The playhead the kernel holds. A rebuild returns to it. */
  const position = () => engine.stats.snapshot().playback.currentTime;
  /** What the element and the kernel hold, for the message of a wait that timed out. */
  const held = (): string => {
    const state = engine.stats.snapshot();
    return JSON.stringify({
      element: {
        currentTime: el.currentTime,
        paused: el.paused,
        seeking: el.seeking,
        ended: el.ended,
        readyState: el.readyState,
        duration: String(el.duration),
        error: el.error?.code ?? null,
        buffered: spans(el.buffered),
        seekable: spans(el.seekable),
      },
      kernel: {
        phase: state.lifecycle.phase,
        playback: state.playback,
        video: video(),
        buffer: state.buffers.get('sb:video'),
      },
      reports,
      trace: story(engine.stats.trace()),
    });
  };
  const session = {
    el,
    engine,
    trick,
    reports,
    video,
    position,
    failed: () => engine.stats.snapshot().tracks.trickFailed === true,
    /** The kernel holds `time` as the playhead: it followed the element's seek. */
    follows: (time: number) => Math.abs(position() - time) < 0.01,
    /** How often the media source was replaced. */
    rebuilds: () =>
      engine.stats
        .trace()
        .filter((entry) => entry.effects.some((effect) => effect.kind === 'resetSource')).length,
    /**
     * Waits for `pred`. A timeout also reports what the element and the
     * kernel hold, because the label does not say which part of a
     * condition stayed false.
     */
    async until(pred: () => boolean, label: string): Promise<void> {
      try {
        await waitFor(pred, label, 20_000);
      } catch (error) {
        throw new Error(`${(error as Error).message}: ${held()}`);
      }
    },
    async stop() {
      attached.delete(session);
      await engine.detach();
      el.remove();
    },
  };
  attached.add(session);
  await session.until(() => el.currentTime > 0.2, 'playback to start');
  return { ...session, main: video() as string };
}

type Session = Awaited<ReturnType<typeof start>>;

/** After the failure: nothing fatal, the normal stream selected, no I-frame track left to use. */
function expectLeft({ engine, trick, reports, main, video }: Session): void {
  expect(engine.error).toBeNull();
  expect(reports.filter((report) => report.fatal)).toEqual([]);
  expect(engine.stats.snapshot().lifecycle.phase).toBe('ready');
  expect(video()).toBe(main);
  expect(trick.available).toBe(false);
}

/**
 * The normal stream shows its picture at `time`. The element reads 0 for a
 * moment after a rebuild, until it has the metadata to seek with.
 */
async function shows({ el, until }: Session, time: number): Promise<void> {
  await until(
    () => !el.seeking && el.readyState >= 2 && Math.abs(el.currentTime - time) < 0.05,
    `the picture at ${time}`,
  );
  expect(el.error).toBeNull();
}

/**
 * An append of the I-frame track's fragment ended, and the buffer reported
 * ranges for it. The kernel's ranges alone do not say so: until the flush
 * of the track switch ends, they are the normal stream's.
 */
function trickAppended({ engine }: Session): boolean {
  const trace = engine.stats.trace();
  // An init segment has a sequence number below zero.
  const loaded = trace.findIndex(
    ({ msg, effects }) =>
      msg.type === 'SEGMENT_LOADED' &&
      msg.trackId === 'video-trick' &&
      msg.seq >= 0 &&
      effects.some((effect) => effect.kind === 'append'),
  );
  // The flush and the init segment report no ranges, and both come first.
  return (
    loaded >= 0 &&
    trace
      .slice(loaded + 1)
      .some(({ msg }) => msg.type === 'SOURCEBUFFER_UPDATEEND' && (msg.ranges?.length ?? 0) > 0)
  );
}

/**
 * The scrub's seek to `time`, as the kernel heard it from the element. Null
 * until the element's last seek is that one, and when the engine sought the
 * element again after it. `endedAt` is the time the element reported when
 * the seek ended, and is absent while the seek is in flight.
 *
 * The element decides where a seek ends. Playwright's WebKit for Linux reads
 * a later time than the one asked when a paused seek ends on data appended
 * after the buffer was flushed: the time asked plus the time played before
 * the pause. The switch to the I-frame track is such a flush.
 */
function scrubSeek({ engine }: Session, time: number): { readonly endedAt?: number } | null {
  const trace = engine.stats.trace();
  let asked = -1;
  trace.forEach(({ msg }, index) => {
    if (msg.type === 'SEEKING') asked = index;
  });
  const seeking = trace[asked]?.msg;
  if (seeking?.type !== 'SEEKING' || Math.abs(seeking.to - time) >= 0.01) return null;
  const since = trace.slice(asked + 1);
  if (since.some(({ effects }) => effects.some((effect) => effect.kind === 'seekElement'))) {
    return null;
  }
  for (const { msg } of since) {
    if (msg.type === 'SEEKED') return { endedAt: msg.at };
  }
  return {};
}

/**
 * The element plays, or it played to the end. The stream lasts two seconds,
 * and an element that ends reports paused.
 */
function playing(el: HTMLVideoElement): boolean {
  return !el.paused || el.ended;
}

/** The drag in progress ends at `time`, and playback goes on from there. */
async function endScrubAt({ el, engine, trick, until }: Session, time: number): Promise<void> {
  expect(trick.scrubbing).toBe(true);
  trick.scrubTo(time);
  trick.scrubEnd(time);
  expect(trick.scrubbing).toBe(false);
  await until(() => playing(el) && el.currentTime > time + 0.3, 'playback to go on');
  expect(el.currentTime).toBeLessThanOrEqual(time + 1);
  expect(el.error).toBeNull();
  expect(engine.error).toBeNull();
  // The next drag has no I-frame track: the page seeks instead.
  expect(() => trick.scrubStart()).toThrow('no I-frame track');
}

describe('an I-frame track that fails while it shows', () => {
  it.runIf(profile !== null)(
    'a decode error during a scrub rebuilds the source where the scrub was',
    async () => {
      const session = await start(iframes(videoInit(), videoSegment()));
      const { el, trick, reports, video, position, failed, rebuilds, stop, until } = session;
      expect(trick.available).toBe(true);
      trick.scrubStart();
      expect(video()).toBe('video-trick');
      trick.scrubTo(0.8);
      // The I-frame track works: its fitted fragment is in the buffer, and
      // the kernel heard of the seek to 0.8. Both stay true once they are,
      // so the wait does not depend on when the element ends the seek.
      await until(
        () => trickAppended(session) && scrubSeek(session, 0.8) !== null,
        'the I-frame fragment and the seek to 0.8',
      );
      expect(video()).toBe('video-trick');
      expect(reports).toEqual([]);
      // The kernel holds the scrub's position: 0.8 while the seek is in
      // flight, then the time at which the element ended it. The rebuild
      // has to return to that position.
      const at = position();
      expect(at).toBeCloseTo(scrubSeek(session, 0.8)?.endedAt ?? 0.8, 2);

      // The element gives up, as it does when a decoder refuses a frame.
      el.dispatchEvent(new Event('error'));

      expect(failed()).toBe(true);
      expectLeft(session);
      expect(reports).toEqual([
        expect.objectContaining({
          code: 'MEDIA_DECODE_ERROR',
          fatal: false,
          recoverable: true,
          trackId: 'video-trick',
        }),
      ]);
      expect(rebuilds()).toBe(1);
      // The new media source shows the normal stream at the same position.
      await shows(session, at);
      expect(el.paused).toBe(true);

      await endScrubAt(session, 1);
      await stop();
    },
    60_000,
  );

  it.runIf(profile !== null)(
    'a scrub whose I-frame track the buffer cannot take goes on as a plain seek',
    async () => {
      // An init segment with an audio track alone. A SourceBuffer refuses
      // an init segment whose tracks differ from its first one, which ends
      // the element with a decode error. A browser that takes it anyway
      // finds no video in what follows.
      let answer = (): void => undefined;
      const hold = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const session = await start(iframes(segment('init-a.mp4'), videoSegment()), hold);
      const { trick, reports, failed, follows, stop, until } = session;
      trick.scrubStart();
      trick.scrubTo(0.8);
      // The rebuild returns to the position the kernel holds. The I-frame
      // track fails only after the kernel followed the scrub there.
      await until(() => follows(0.8), 'the kernel to follow the scrub');
      answer();
      await until(failed, 'the I-frame track to fail');

      expectLeft(session);
      const report = reports.find((entry) => entry.trackId === 'video-trick');
      expect(report).toMatchObject({ fatal: false, recoverable: true });
      await shows(session, 0.8);

      await endScrubAt(session, 1);
      // Whatever the browser reported after the first failure, none of it was fatal.
      expect(reports.filter((entry) => entry.fatal)).toEqual([]);
      await stop();
    },
    60_000,
  );

  it.runIf(profile !== null)(
    'a scan whose I-frame range does not load ends on the normal stream, playing',
    async () => {
      const session = await start(iframes(videoInit(), MISSING));
      const { el, engine, trick, reports, failed, rebuilds, stop, until } = session;
      const stops: unknown[] = [];
      engine.on('trick:stopped', (payload) => stops.push(payload));
      trick.setRate(4);
      await until(failed, 'the I-frame track to fail');

      expectLeft(session);
      expect(stops).toEqual([{ rate: 4, reason: 'error' }]);
      expect(trick.rate).toBe(1);
      expect(reports).toContainEqual(
        expect.objectContaining({ fatal: false, trackId: 'video-trick', status: 404 }),
      );
      // The element was sound: the same media source plays on.
      expect(rebuilds()).toBe(0);
      expect(el.playbackRate).toBe(1);
      const at = el.currentTime;
      await until(() => playing(el) && el.currentTime > at + 0.3, 'playback to go on');
      expect(el.error).toBeNull();
      expect(() => trick.setRate(4)).toThrow('no I-frame track');
      await stop();
    },
    60_000,
  );

  it.runIf(profile !== null)(
    'the same element error outside a scan or a scrub is fatal, as before',
    async () => {
      const { el, engine, reports, failed, rebuilds, stop } = await start(
        iframes(videoInit(), videoSegment()),
      );
      el.dispatchEvent(new Event('error'));
      expect(reports.at(-1)).toMatchObject({ code: 'MEDIA_DECODE_ERROR', fatal: true });
      expect(engine.error?.code).toBe('MEDIA_DECODE_ERROR');
      expect(engine.stats.snapshot().lifecycle.phase).toBe('error');
      expect(rebuilds()).toBe(0);
      // The I-frame track itself did nothing wrong.
      expect(failed()).toBe(false);
      await stop();
    },
    60_000,
  );
});
