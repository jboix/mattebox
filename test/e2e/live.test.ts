import { afterEach, expect, it } from 'vitest';
import { boot, disposeAll, flavor, play, sleep, start, traceEvents, until } from './harness.js';

// Streams with no end: the fixture server slides a window over the
// generated segments, anchored at boot time. The HLS edge is read from
// the playlist; the DASH edge is computed from the clock.

afterEach(disposeAll);

it('17. hls live plays continuously and the window slides', async () => {
  const player = await boot({ src: 'hls-live' });
  await play(player, 1, 15_000);
  const { engine, video } = player;
  const early = { t: video.currentTime, edge: engine.live?.edge ?? null };
  expect(early.edge).not.toBeNull();
  await sleep(12_000);
  // Playback kept pace with the sliding window: the playhead advanced in
  // real time, the edge moved, and latency stayed inside the hold-back.
  expect(video.currentTime).toBeGreaterThan(early.t + 10);
  expect(engine.live?.edge as number).toBeGreaterThan(early.edge as number);
  expect(engine.live?.latency as number).toBeLessThan(8);
  expect(engine.error?.code ?? null).toBeNull();
});

it('18. dash live plays with a computed window', async () => {
  const player = await boot({ src: 'dash-live' });
  await play(player, 1, 20_000);
  await sleep(10_000);
  expect(player.video.currentTime).toBeGreaterThan(9);
  expect(player.engine.live?.edge ?? null).not.toBeNull();
  expect(player.engine.error?.code ?? null).toBeNull();
});

it('19. seekToEdge lands within the hold-back', async () => {
  const player = await boot({ src: 'hls-live' });
  await play(player, 1, 15_000);
  const { engine, video } = player;
  // Fall behind on purpose, then jump.
  video.pause();
  await sleep(9_000);
  start(player);
  engine.live?.seekToEdge();
  await until(
    () => {
      const edge = engine.live?.edge ?? null;
      return edge !== null && Math.abs(video.currentTime - edge) < 3;
    },
    'playhead within 3 s of the edge',
    15_000,
  );
  expect(engine.live?.atEdge ?? false).toBe(true);
});

it('70. the live start plays from the edge without waiting for recovery', async () => {
  // Joined 20 s in, so the edge is a segment boundary inside the window and
  // the start seek lands just before the first segment of each track. With
  // audio in a buffer of its own Chrome waits at such a seek, for media that
  // no fetch brings: video alone it plays across. Left there, playback
  // starts only when the watchdog has reported twice and recovery nudges.
  const player = await boot({
    src: 'hls-live',
    url: `/live/${flavor}/master-av.m3u8?t0=${Date.now() - 20_000}`,
  });
  const { engine, video } = player;
  start(player);
  await until(
    () => video.played.length > 0 && video.played.end(0) - video.played.start(0) > 0.5,
    'half a second played',
    15_000,
  );
  // The watchdog reports a stall where the playhead waits: none at the edge.
  const stalls = engine.stats
    .trace()
    .flatMap((entry) => (entry.msg.type === 'STALLED' && entry.msg.at > 0 ? [entry.msg.at] : []));
  expect(stalls).toEqual([]);
  expect(traceEvents(player)).not.toContain('recovery:nudge');
  expect(engine.error?.code ?? null).toBeNull();
});

it('71. a paused seek just before buffered media ends without waiting for recovery', async () => {
  // The playlist of a broadcast that ended 2 minutes ago: 20 s on demand,
  // with audio in a buffer of its own, where Chrome waits at a seek that
  // lands before a range. A 2 s buffer goal leaves the buffers apart.
  const player = await boot({
    src: 'hls-live',
    url: `/live/${flavor}/master-av.m3u8?t0=${Date.now() - 200_000}`,
  });
  const { engine, video } = player;
  engine.dispatch({ type: 'SET_BUFFER_GOAL', seconds: 2 });
  await play(player, 0.3, 15_000);
  video.pause();
  video.currentTime = 14;
  await until(() => !video.seeking && video.readyState >= 2, 'media at 14 s', 10_000);
  let start = 0;
  for (let i = 0; i < video.buffered.length; i += 1) {
    if (video.buffered.start(i) <= 14 && video.buffered.end(i) > 14)
      start = video.buffered.start(i);
  }
  expect(start).toBeGreaterThan(11);
  // 0.2 s before the range: the scheduler fetches nothing for a gap this
  // small, so no append comes to move the seek.
  video.currentTime = start - 0.2;
  await until(() => !video.seeking, 'the seek before the range ended', 10_000);
  expect(video.currentTime).toBeGreaterThan(start);
  expect(video.currentTime).toBeLessThan(start + 0.2);
  // The watchdog reports a seek that waits: none before the range.
  const stalls = engine.stats
    .trace()
    .flatMap((entry) =>
      entry.msg.type === 'STALLED' && Math.abs(entry.msg.at - start) < 1 ? [entry.msg.at] : [],
    );
  expect(stalls).toEqual([]);
  expect(traceEvents(player)).not.toContain('recovery:nudge');
  expect(engine.error?.code ?? null).toBeNull();
});
