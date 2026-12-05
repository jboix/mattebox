# 04 Live streaming

This chapter covers the live adapters, the live edge, and wall-clock time.

## Live adapters

Each protocol has a live adapter that builds on its VOD adapter. Load both.

```ts
import dashCmaf from 'mattebox/protocols/dash-cmaf';
import dashLive from 'mattebox/protocols/dash-live';
import hlsCmaf from 'mattebox/protocols/hls-cmaf';
import hlsLive from 'mattebox/protocols/hls-live';

const engine = mattebox({ stages: [hlsCmaf(), hlsLive(), dashCmaf(), dashLive()] });
```

A live manifest loaded without its live adapter plays what the first manifest
listed and then stops.

## What they do

| Adapter     | Behavior                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hls-live`  | Reloads the active playlists on the target-duration cadence. Reconciles the sliding window. Converts to VOD on `EXT-X-ENDLIST`                        |
| `dash-live` | Computes the window from `availabilityStartTime` and the wall clock. Corrects clock skew with `UTCTiming`. Refreshes the MPD on `minimumUpdatePeriod` |

Both refresh every active track, so audio and subtitles don't run dry while
the video keeps going.

An HLS playlist can load after playback started: an I-frame playlist at the
first scrub, an audio language you select later. The engine places it on
the timeline that already plays.

- With `EXT-X-PROGRAM-DATE-TIME` in the playlists, the dates place it.
- Without dates, a media sequence number that a loaded playlist of another
  track shares places it.
- Without either, it starts where the loaded window starts. That is right
  to within one segment.

`dash-live` reads the first `UTCTiming` element, as VHS does.

| Scheme                    | Where the server time comes from                    |
| ------------------------- | --------------------------------------------------- |
| `direct`                  | The `value` attribute, the time the MPD was written |
| `http-head`               | The `Date` header of a HEAD request to `value`      |
| `http-xsdate`, `http-iso` | The body of a GET request to `value`                |

- Without a `UTCTiming` element, or when its server fails, the `Date`
  header of the MPD response gives the time. Without that, the client
  clock counts as right.
- A cross-origin server must expose `Date` with
  `Access-Control-Expose-Headers`.
- The clock syncs again when a reload brings a changed MPD.

Both loops stop on `engine.suspend()` and start again on `engine.resume()`.
The resume reloads every active playlist (or the MPD) before any segment is
scheduled, and the playhead rejoins at the live edge. See
[chapter 01](01-getting-started.md#suspend-and-resume).

## engine.live

Either adapter adds `engine.live`. It works the same for both protocols.
Its type is `LiveApi`, from `mattebox/protocols/hls-live` or
`mattebox/protocols/dash-live`.

| Member         | Meaning                                               |
| -------------- | ----------------------------------------------------- |
| `edge`         | Where `seekToEdge()` lands, in presentation time      |
| `latency`      | Seconds between the availability end and the playhead |
| `atEdge`       | True within two seconds of the edge                   |
| `seekToEdge()` | Seeks to the edge                                     |

```ts
if ('live' in engine && !engine.live.atEdge) {
  goLiveButton.hidden = false;
}
goLiveButton.onclick = () => engine.live.seekToEdge();
```

A seek before the window start is clamped to the window start.

## Hold-back

The edge sits behind the end of the window by the hold-back. Playback
starts there.

| Source                                             | Hold-back                     |
| -------------------------------------------------- | ----------------------------- |
| HLS with `EXT-X-SERVER-CONTROL:HOLD-BACK`          | `HOLD-BACK`                   |
| HLS without it                                     | Three target durations        |
| LL-HLS through `hls-ll`, while the parts play      | `PART-HOLD-BACK`              |
| DASH through `dash-ll` with a `ServiceDescription` | `Latency@target`              |
| DASH with `@suggestedPresentationDelay`            | `@suggestedPresentationDelay` |
| DASH without it                                    | 10 seconds                    |

## Low-latency HLS

The `hls-ll` stage plays LL-HLS (RFC 8216bis). It contains `hls-cmaf` and
`hls-live`, so you load it in their place.

```ts
import hlsLl from 'mattebox/protocols/hls-ll';
import liveCatchup from 'mattebox/stages/live-catchup';

const engine = mattebox({ stages: [hlsLl(), liveCatchup()] });
```

The `hls-ll`, `dual-ll`, and `full` presets carry it.

| Feature                  | Tags                                        | Behavior                                                                     |
| ------------------------ | ------------------------------------------- | ---------------------------------------------------------------------------- |
| Parts                    | `EXT-X-PART`, `EXT-X-PART-INF`              | The newest segments play from their parts, as each part appears              |
| Preload hints            | `EXT-X-PRELOAD-HINT`                        | The next part is requested before it exists; the server answers when it does |
| Blocking playlist reload | `CAN-BLOCK-RELOAD`, `_HLS_msn`, `_HLS_part` | Each playlist answer asks at once for the next part                          |
| Delta updates            | `CAN-SKIP-UNTIL`, `EXT-X-SKIP`, `_HLS_skip` | Reloads ask for the newest part of the playlist only                         |
| Rendition reports        | `EXT-X-RENDITION-REPORT`                    | A quality switch loads the new playlist at its last part, without waiting    |
| Hold-back                | `PART-HOLD-BACK`                            | Playback starts and holds that far behind the end                            |

- A rendition switch, a seek, and the start land on a part marked
  `INDEPENDENT=YES`.
- A playlist without parts plays its whole segments at `HOLD-BACK`.
- A server that does not block gets its playlist reloaded on the target
  duration, as `hls-live` does.
- A segment keyed with `AES-128` plays whole, since the key covers the
  whole segment.
- A preload hint the server drops is no error.
- ABR measures a preload hint from its response headers on, so the time
  the server holds the request does not count as a slow link.

## Low-latency DASH

The `dash-ll` stage plays low-latency DASH (DASH-IF IOP low-latency
modes). It contains `dash-cmaf` and `dash-live`, so you load it in their
place.

```ts
import dashLl from 'mattebox/protocols/dash-ll';
import liveCatchup from 'mattebox/stages/live-catchup';

const engine = mattebox({ stages: [dashLl(), liveCatchup()] });
```

The `dash-ll`, `dual-ll`, and `full` presets carry it.

| Feature          | MPD signal                                                                  | Behavior                                                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Early requests   | `@availabilityTimeOffset` on SegmentTemplate, else on the first MPD BaseURL | A segment is requested that many seconds before it ends; `INF` means once it starts                                                                       |
| Chunked segments | `@availabilityTimeComplete="false"`, from the same element                  | Each `moof` and `mdat` pair appends as it arrives                                                                                                         |
| Target latency   | `ServiceDescription` `Latency@target`                                       | Playback starts and holds that far behind the end. Without it, `@suggestedPresentationDelay`, else four `@maxSegmentDuration`, else four `@minBufferTime` |
| Catch-up bounds  | `ServiceDescription` `PlaybackRate`, `Latency@max`                          | `live-catchup` uses them where you set no option                                                                                                          |

- The ServiceDescription is the last one scoped to DVB low latency, else
  the last one without a Scope.
- ABR measures a chunked segment chunk by chunk, from each chunk's first
  bytes to its end, as dash.js does. The pauses between chunks are the
  encoder's, not the link's.
- Without at least three chunks that took a measurable time, the segment
  counts its whole download time.
- An MPD without these signals plays as `dash-cmaf` and `dash-live` play
  it.
- The `dash` presets do not request early, since they read each segment
  whole: a segment requested early would take as long as the encoder.

## Live catch-up

The `live-catchup` stage holds a target latency. Without it, a stream that
stalls once stays that much further behind the edge. It works as dash.js's
default catch-up.

- It acts on low-latency streams: LL-HLS playing from parts, and DASH with
  chunked segments. Set `enabled: true` to hold every live stream, or
  `false` for none.
- Behind the target, playback speeds up, towards `maxRate`.
- Closer than the target, playback slows down, towards `minRate`.
- The rate follows the drift on a curve: one second off reaches nearly the
  bound.
- After a stall, the rate stays at 1 until half the target is buffered.
- More than `maxDrift` seconds behind the target, it seeks to the edge.
- After you seek or resume, it holds the latency you moved to.
  `engine.live.seekToEdge()` brings back the target.
- It writes the rate while the stream is live, over a rate your page set.
- Before the page's first user interaction it changes no rate, and only
  seeks. WebKit pauses a video that started without a gesture when its
  rate changes.

| Option          | Default                     | Meaning                                                   |
| --------------- | --------------------------- | --------------------------------------------------------- |
| `enabled`       | Low-latency streams only    | `true` holds every live stream, `false` none              |
| `targetLatency` | The hold-back               | Seconds behind the live edge to hold                      |
| `minRate`       | The manifest's, else 0.5    | The slowest rate, at least 0.5                            |
| `maxRate`       | The manifest's, else 1.5    | The fastest rate, at most 2                               |
| `maxDrift`      | From `Latency@max`, else 12 | Seconds behind the target past which it seeks to the edge |

It adds `engine.catchup`.

| Member         | Meaning                                                           |
| -------------- | ----------------------------------------------------------------- |
| `target`       | The latency it holds, in seconds, or null when nothing live plays |
| `latency`      | Seconds from the moving edge to the playhead, or null             |
| `rate`         | The rate it set last; 1 while it does not act                     |
| `active`       | True while it holds the target, not a latency you moved to        |
| `setTarget(s)` | Sets the target; null returns to the hold-back                    |

`engine.catchup.latency` adds the time since the window last moved, as
hls.js does. `engine.live.latency` counts to the window end the last
playlist reported.

| Event            | Payload                     |
| ---------------- | --------------------------- |
| `catchup:rate`   | `{ rate, latency, target }` |
| `catchup:seek`   | `{ latency, target }`       |
| `catchup:source` | `{}`                        |

`catchup:source` fires when a source loads or unloads. The stage then
gives the element back its rate and returns to the target.

A speed menu reads `video.playbackRate`, so it shows the catch-up rate.
Hide the menu while `engine.catchup.active` is true.

## The pdt stage

Program date time in HLS and `availabilityStartTime` in DASH anchor the
timeline to a wall clock. The `pdt` stage converts in both directions.
Every preset includes it.

```ts
import pdt from 'mattebox/stages/pdt';

const engine = mattebox({ stages: [hlsCmaf(), hlsLive(), pdt()] });

const wall = engine.pdt.toWallClock(video.currentTime); // epoch seconds or null
const presentation = engine.pdt.toPresentationTime(Date.now() / 1000);
```

Use it to show a clock on the scrub bar or to seek to a broadcast time.

## The cmaf-timing stage

Packagers write whatever clock they like into each segment's `tfdt`: a
live packager writes the wall clock, and some VOD packagers start the
media clock seconds after zero. Without correction the segments land away
from the playhead. The `cmaf-timing` stage reads where each segment's
media clock starts, and the kernel sets the SourceBuffer `timestampOffset`
that lands the segment at its manifest time. It sets one offset per
timeline, from the first video segment, and applies it to audio too, so
the tracks keep the alignment their shared clock gives them. The bytes are
never rewritten.

```ts
import cmafTiming from 'mattebox/stages/cmaf-timing';

const engine = mattebox({ stages: [dashCmaf(), dashLive(), cmafTiming()] });
```

Every preset includes it. The symptom without it is a stream that buffers
but never plays, or plays a few seconds and stalls, and the manifest gives
no hint. Load it in any hand-built stack.

## The recovery stage

Live streams fail more often than VOD: stale segments, CDN errors, stalls at
discontinuities. Load `recovery` on every live stack.
[Chapter 09](09-events-and-errors.md) describes what it does.

## Example

A live player with a "go live" button and a latency readout.

```ts
import { mattebox } from 'mattebox';
import hlsCmaf from 'mattebox/protocols/hls-cmaf';
import hlsLive from 'mattebox/protocols/hls-live';
import pdt from 'mattebox/stages/pdt';
import recovery from 'mattebox/stages/recovery';

const video = document.querySelector('video');
const engine = mattebox({ stages: [hlsCmaf(), hlsLive(), pdt(), recovery()] });

await engine.attach(video);
engine.load('https://example.com/channel/master.m3u8');

video.addEventListener('timeupdate', () => {
  const latency = engine.live.latency;
  readout.textContent = latency === null ? '' : `${latency.toFixed(1)}s behind`;
  goLive.disabled = engine.live.atEdge;
});
goLive.onclick = () => engine.live.seekToEdge();
```

Next: [05 Quality and ABR](05-quality-and-abr.md).
