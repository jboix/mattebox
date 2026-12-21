/**
 * A scrub on a real media element. A pointer gives a position every 17 ms,
 * and a write of `currentTime` restarts the element's seek, so the stage
 * runs one seek at a time. The stream is the one-segment VOD the other
 * engine tests play, with an I-frame playlist beside it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mattebox } from '../../../src/index.js';
import hlsCmaf from '../../../src/protocols/hls-cmaf/index.js';
import trickPlay from '../../../src/stages/trick-play/index.js';
import type { TraceEntry } from '../../../src/types/kernel.js';
import { inMemoryHls, pickVideoProfile, waitFor } from './helpers.js';

const profile = pickVideoProfile();
const ORIGIN = 'https://scrub.test';

const segment = (name: string) => new URL(`../../fixtures/segments/${name}`, import.meta.url).href;

/** An I-frame playlist of one 2 s entry, the whole fixture segment. */
const IFRAMES = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-I-FRAMES-ONLY
#EXT-X-MAP:URI="${segment(profile?.init ?? '')}"
#EXTINF:2.0,
${segment(profile?.seg ?? '')}
#EXT-X-ENDLIST
`;

/** What the element holds and the last messages of the trace, for the message of a wait that timed out. */
function held(el: HTMLVideoElement, trace: readonly TraceEntry[]): string {
  const buffered: string[] = [];
  for (let i = 0; i < el.buffered.length; i += 1) {
    buffered.push(`${el.buffered.start(i)}-${el.buffered.end(i)}`);
  }
  const story = trace
    .filter(({ msg }) => msg.type !== 'TIME_UPDATE')
    .slice(-40)
    .map(({ msg, effects }) => {
      const time =
        'to' in msg ? ` at ${String(msg.to)}` : 'at' in msg ? ` at ${String(msg.at)}` : '';
      const ranges = 'ranges' in msg ? ` ${JSON.stringify(msg.ranges)}` : '';
      return [msg.type, ...effects.map((effect) => effect.kind)].join(' ') + ranges + time;
    });
  return JSON.stringify({
    currentTime: el.currentTime,
    paused: el.paused,
    seeking: el.seeking,
    ended: el.ended,
    readyState: el.readyState,
    error: el.error?.code ?? null,
    buffered,
    story,
  });
}

let stop: (() => Promise<void>) | null = null;

afterEach(async () => {
  await stop?.();
  stop = null;
});

describe('scrubbing on a media element', () => {
  it.runIf(profile !== null)(
    'a burst of positions seeks the first and the last, one after the other',
    async () => {
      if (profile === null) return;
      const el = document.createElement('video');
      el.muted = true;
      document.body.appendChild(el);
      const source = inMemoryHls(profile, ORIGIN, IFRAMES);
      const engine = mattebox({
        stages: [hlsCmaf(), trickPlay()],
        transport: { fetchImpl: source.fetchImpl },
        config: { traceCapacity: 2000 },
      });
      stop = async () => {
        await engine.detach();
        el.remove();
      };
      await engine.attach(el);
      const trick = engine.trick;
      if (trick === undefined) throw new Error('no trick-play stage');
      engine.load(source.url);
      void el.play().catch(() => undefined);
      await waitFor(() => el.currentTime > 0.2, 'playback to start', 20_000);

      trick.scrubStart();
      // Thirty positions in one task, as a pointer that outruns every seek.
      const asked: number[] = [];
      for (let i = 0; i < 30; i += 1) asked.push(0.3 + i * 0.04);
      const last = asked[asked.length - 1] as number;
      for (const time of asked) trick.scrubTo(time);

      /**
       * The positions of the burst the element sought, in order, as the
       * kernel heard them. The kernel seeks the element too, after the
       * switch of track, so a position counts once however often in a row.
       */
      const heard = (): number[] => {
        const seeks: number[] = [];
        for (const { msg } of engine.stats.trace()) {
          if (msg.type !== 'SEEKING') continue;
          const position = asked.find((time) => Math.abs(time - msg.to) < 0.005);
          if (position !== undefined && position !== seeks[seeks.length - 1]) seeks.push(position);
        }
        return seeks;
      };
      await waitFor(() => heard().includes(last), 'the seek to the last position', 20_000);
      // The first seek was not replaced by the 29 positions behind it, and
      // none of those between was sought: the last one followed when the
      // first seek ended, or after half a second.
      expect(heard()).toEqual([asked[0], last]);

      // Ended on the last position, nothing is left waiting behind it.
      trick.scrubEnd(last);
      try {
        // The stream ends half a second after the last position, and an
        // element that ends reports paused.
        await waitFor(
          () => (!el.paused || el.ended) && el.currentTime > last,
          'playback to go on',
          20_000,
        );
      } catch (error) {
        // The label does not say which part of the condition stayed false.
        throw new Error(`${(error as Error).message}: ${held(el, engine.stats.trace())}`);
      }
      expect(heard()).toEqual([asked[0], last]);
      expect(engine.error).toBeNull();
    },
    60_000,
  );
});
