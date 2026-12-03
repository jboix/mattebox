/**
 * An I-frame track that fails while it shows. The stream is the one-segment
 * VOD the other engine tests play (two seconds of video), with an I-frame
 * playlist beside it. Playback has to go on without the I-frame track, and
 * the same failure outside a scan or a scrub has to stay fatal.
 */
import { describe, expect, it } from 'vitest';
import { mattebox } from '../../../src/index.js';
import hlsCmaf from '../../../src/protocols/hls-cmaf/index.js';
import trickPlay from '../../../src/stages/trick-play/index.js';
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
 * An I-frame playlist of one 4 s entry: an init segment and a resource.
 * The entry is the whole resource: a fragment the stage fits to its slot
 * by keeping its key frames.
 */
function iframes(init: string, resource: string): string {
  return `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-I-FRAMES-ONLY
#EXT-X-MAP:URI="${init}"
#EXTINF:4.0,
${resource}
#EXT-X-ENDLIST
`;
}

async function start(playlist: string) {
  if (profile === null) throw new Error('no video profile');
  const el = document.createElement('video');
  el.muted = true;
  document.body.appendChild(el);
  const source = inMemoryHls(profile, ORIGIN, playlist);
  const engine = mattebox({
    stages: [hlsCmaf(), trickPlay()],
    transport: {
      fetchImpl: (url: string, init: RequestInit) =>
        url === MISSING
          ? Promise.resolve(new Response(null, { status: 404 }))
          : source.fetchImpl(url, init),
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
  await waitFor(() => el.currentTime > 0.2, 'playback to start', 20_000);
  const video = () => engine.stats.snapshot().tracks.active.get('video');
  return {
    el,
    engine,
    trick,
    reports,
    main: video() as string,
    video,
    failed: () => engine.stats.snapshot().tracks.trickFailed === true,
    /** How often the media source was replaced. */
    rebuilds: () =>
      engine.stats
        .trace()
        .filter((entry) => entry.effects.some((effect) => effect.kind === 'resetSource')).length,
    async stop() {
      await engine.detach();
      el.remove();
    },
  };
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
async function shows({ el }: Session, time: number): Promise<void> {
  await waitFor(
    () => !el.seeking && el.readyState >= 2 && Math.abs(el.currentTime - time) < 0.05,
    `the picture at ${time}`,
    20_000,
  );
  expect(el.error).toBeNull();
}

/** The drag in progress ends at `time`, and playback goes on from there. */
async function endScrubAt({ el, engine, trick }: Session, time: number): Promise<void> {
  expect(trick.scrubbing).toBe(true);
  trick.scrubTo(time);
  trick.scrubEnd(time);
  expect(trick.scrubbing).toBe(false);
  await waitFor(() => !el.paused && el.currentTime > time + 0.3, 'playback to go on', 20_000);
  expect(el.currentTime).toBeLessThan(time + 1);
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
      const { el, engine, trick, reports, video, failed, rebuilds, stop } = session;
      expect(trick.available).toBe(true);
      trick.scrubStart();
      expect(video()).toBe('video-trick');
      trick.scrubTo(0.8);
      // The I-frame track works: its fitted fragment is in the buffer.
      const trickBuffered = () => {
        const state = engine.stats.snapshot();
        return (
          (state.buffers.get('sb:video')?.ranges.length ?? 0) > 0 &&
          Math.abs(state.playback.currentTime - 0.8) < 0.01
        );
      };
      await waitFor(trickBuffered, 'the I-frame fragment', 20_000);
      expect(video()).toBe('video-trick');
      expect(reports).toEqual([]);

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
      await shows(session, 0.8);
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
      const session = await start(iframes(segment('init-a.mp4'), videoSegment()));
      const { trick, reports, failed, stop } = session;
      trick.scrubStart();
      trick.scrubTo(0.8);
      await waitFor(failed, 'the I-frame track to fail', 20_000);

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
      const { el, engine, trick, reports, failed, rebuilds, stop } = session;
      const stops: unknown[] = [];
      engine.on('trick:stopped', (payload) => stops.push(payload));
      trick.setRate(4);
      await waitFor(failed, 'the I-frame track to fail', 20_000);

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
      await waitFor(() => !el.paused && el.currentTime > at + 0.3, 'playback to go on', 20_000);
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
