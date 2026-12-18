import { describe, expect, it } from 'vitest';
import type {
  Effect,
  IndexedSegments,
  InflightRequest,
  Period,
  Rendition,
  Segment,
  TimeRangesSnapshot,
} from '../../../src/index.js';
import { createReducer } from '../../../src/kernel/reducer.js';
import type { ScheduleInput, ScheduleTrackInput } from '../../../src/kernel/scheduler.js';
import { bufferedEndFrom, reachesEnd, schedule } from '../../../src/kernel/scheduler.js';
import { createMseSink } from '../../../src/kernel/sinks/mse-sink.js';
import { createNullSink } from '../../helpers/null-sink.js';
import { deepFreeze, readyStateWithInflight } from './helpers.js';

const reduce = createReducer();

function vodRendition(count: number, duration = 4): Rendition {
  const segments = Array.from({ length: count }, (_, seq) => ({
    seq,
    start: seq * duration,
    duration,
    url: `https://cdn.example/v/${seq}.m4s`,
  }));
  return { id: 'v-1', bitrate: 1_000_000, codecs: 'avc1', mimeType: 'video/mp4', segments };
}

function vodPeriod(rendition: Rendition): Period {
  return {
    id: 'p0',
    start: 0,
    tracks: [
      {
        id: 'v',
        contentType: 'video',
        mimeType: 'video/mp4',
        protection: null,
        renditions: [rendition],
      },
    ],
  };
}

function track(overrides: Partial<ScheduleTrackInput> = {}): ScheduleTrackInput {
  const rendition = vodRendition(100);
  return {
    trackId: 'v',
    period: vodPeriod(rendition),
    rendition,
    ranges: [],
    sbId: 'sb:video',
    inflight: [],
    ...overrides,
  };
}

function input(overrides: Partial<ScheduleInput> = {}): ScheduleInput {
  return { currentTime: 0, bufferGoal: 30, tokenSeq: 0, tracks: [track()], ...overrides };
}

describe('a segment whose media ran short of its playlist duration', () => {
  it('is not fetched again once the buffered run passes its midpoint; the next one is', () => {
    // Segment 2 (8-12 s) was appended but its media ends at 11.7 s.
    const result = schedule(input({ tracks: [track({ ranges: [{ start: 0, end: 11.7 }] })] }));
    expect(result.requests.map((r) => r.seq)).toEqual([3]);
  });

  it('is fetched when the run ends before its midpoint, which reads as not yet appended', () => {
    const result = schedule(input({ tracks: [track({ ranges: [{ start: 0, end: 8.9 }] })] }));
    expect(result.requests.map((r) => r.seq)).toEqual([2]);
  });

  it('walks past segments buffered beyond the hole, so a hole wider than the tolerance never loops', () => {
    // Segments 3 and 4 (12-20 s) already sit beyond the 11.7-12 hole.
    const result = schedule(
      input({
        tracks: [
          track({
            ranges: [
              { start: 0, end: 11.7 },
              { start: 12, end: 20 },
            ],
          }),
        ],
      }),
    );
    expect(result.requests.map((r) => r.seq)).toEqual([5]);
  });

  it('stops walking once what lies beyond the hole already meets the buffer goal', () => {
    const result = schedule(
      input({
        tracks: [
          track({
            ranges: [
              { start: 0, end: 11.7 },
              { start: 12, end: 40 },
            ],
          }),
        ],
      }),
    );
    expect(result.requests).toEqual([]);
  });

  it('as the last segment yields no fetch instead of a loop', () => {
    const rendition = vodRendition(3);
    const result = schedule(
      input({
        tracks: [
          track({ rendition, period: vodPeriod(rendition), ranges: [{ start: 0, end: 11.7 }] }),
        ],
      }),
    );
    expect(result.requests).toEqual([]);
  });
});

describe('a segment whose first keyframe sits past its midpoint', () => {
  // The packager cut segments off the GOP grid: segment 0 (0-4 s) carries
  // its first sync sample at 2.88 s, so MSE drops the frames before it and
  // the append shows up as 2.88-4. Real case: an RTS VOD asset with
  // keyframes at 1.44 s + 2k on a 2 s segmentation.
  it('counts as appended once its tail is buffered; the next one is fetched', () => {
    const result = schedule(input({ tracks: [track({ ranges: [{ start: 2.88, end: 4 }] })] }));
    expect(result.requests.map((r) => r.seq)).toEqual([1]);
  });

  it('walks past the following segments that appended continuously', () => {
    const result = schedule(input({ tracks: [track({ ranges: [{ start: 2.88, end: 12 }] })] }));
    expect(result.requests.map((r) => r.seq)).toEqual([3]);
  });

  it('a sliver shorter than the tolerance at the tail still reads as not appended', () => {
    const result = schedule(input({ tracks: [track({ ranges: [{ start: 3.9, end: 4 }] })] }));
    expect(result.requests.map((r) => r.seq)).toEqual([0]);
  });

  // Real case: an RTS VOD asset whose segment 4 (6-8 s) carries its first
  // keyframe at 7.76 s, one hundredth past the tail probe, so MSE keeps
  // 7.76-8.12 of it. The buffer knows it received the segment, and a
  // second fetch of the same bytes leaves the same sliver.
  it('a segment the buffer already received is not fetched again, whatever it left', () => {
    const appended = [{ renditionId: 'v-1', seq: 0 }];
    const sliver = schedule(
      input({ tracks: [track({ ranges: [{ start: 3.9, end: 4 }], appended })] }),
    );
    expect(sliver.requests.map((r) => r.seq)).toEqual([1]);
    const nothing = schedule(input({ tracks: [track({ ranges: [], appended })] }));
    expect(nothing.requests.map((r) => r.seq)).toEqual([1]);
    // Another rendition's segment 0 is a different segment.
    const other = schedule(
      input({ tracks: [track({ ranges: [], appended: [{ renditionId: 'v-9', seq: 0 }] })] }),
    );
    expect(other.requests.map((r) => r.seq)).toEqual([0]);
    // Every segment received since the seek stays skipped, not only the last.
    const two = schedule(
      input({
        tracks: [
          track({
            ranges: [{ start: 3.9, end: 4 }],
            appended: [
              { renditionId: 'v-1', seq: 0 },
              { renditionId: 'v-1', seq: 1 },
            ],
          }),
        ],
      }),
    );
    expect(two.requests.map((r) => r.seq)).toEqual([2]);
  });
});

describe('buffer goal', () => {
  it('emits nothing when the goal is reached', () => {
    const result = schedule(input({ tracks: [track({ ranges: [{ start: 0, end: 32 }] })] }));
    expect(result.effects).toEqual([]);
    expect(result.requests).toEqual([]);
  });

  it('emits exactly one fetch per track below goal, never a burst', () => {
    const audio = vodRendition(100, 2);
    const result = schedule(
      input({
        tracks: [
          track({ ranges: [{ start: 0, end: 8 }] }),
          track({
            trackId: 'a',
            rendition: audio,
            period: vodPeriod(audio),
            ranges: [],
            sbId: 'sb:audio',
          }),
        ],
      }),
    );
    expect(result.effects.filter((e) => e.kind === 'fetch')).toHaveLength(2);
    expect(result.requests.map((r) => [r.trackId, r.seq])).toEqual([
      ['v', 2],
      ['a', 0],
    ]);
    // The same input again, with those requests in flight, adds nothing.
    const again = schedule(
      input({
        tokenSeq: result.tokenSeq,
        tracks: [
          track({
            ranges: [{ start: 0, end: 8 }],
            inflight: [result.requests[0] as InflightRequest],
          }),
          track({
            trackId: 'a',
            rendition: audio,
            period: vodPeriod(audio),
            sbId: 'sb:audio',
            inflight: [result.requests[1] as InflightRequest],
          }),
        ],
      }),
    );
    expect(again.effects).toEqual([]);
  });

  it('tolerates coalesced and rounded ranges from the sink', () => {
    // Browsers report 3.98 where 4.0 was appended and merge close ranges.
    const ranges: TimeRangesSnapshot = [
      { start: 0.02, end: 3.98 },
      { start: 4.01, end: 7.99 },
    ];
    expect(bufferedEndFrom(ranges, 0, 0.25)).toBeCloseTo(7.99);
    const result = schedule(input({ tracks: [track({ ranges })] }));
    // Continues from the coalesced end: next is segment 2, not a refetch of 0 or 1.
    expect(result.requests[0]?.seq).toBe(2);
  });
});

describe('the end of a VOD presentation', () => {
  // 100 segments of 4 s: the presentation ends at 400.
  it('a playhead at the very end fetches the last segment', () => {
    const result = schedule(input({ currentTime: 400, duration: 400 }));
    expect(result.requests[0]?.seq).toBe(99);
  });

  it('the playhead alone never reaches the end', () => {
    expect(reachesEnd([], 400, 400, 0.25)).toBe(false);
    // Buffered up to 390 from the start: a skip to the end has nothing there.
    expect(reachesEnd([{ start: 0, end: 390 }], 400, 400, 0.25)).toBe(false);
  });

  it('media buffered from the playhead through the duration reaches it', () => {
    expect(reachesEnd([{ start: 396, end: 400 }], 400, 400, 0.25)).toBe(true);
    expect(
      reachesEnd(
        [
          { start: 380, end: 392 },
          { start: 392.1, end: 400 },
        ],
        385,
        400,
        0.25,
      ),
    ).toBe(true);
    // A gap on the way does not.
    expect(
      reachesEnd(
        [
          { start: 380, end: 390 },
          { start: 396, end: 400 },
        ],
        385,
        400,
        0.25,
      ),
    ).toBe(false);
  });
});

describe('seek handling', () => {
  it('seek mid-fetch aborts, then reschedules the correct segment', () => {
    const first = schedule(input());
    expect(first.requests[0]?.seq).toBe(0);

    const state = readyStateWithInflight(first.requests);
    const [afterSeek, fx] = reduce(deepFreeze(structuredClone(state)), { type: 'SEEK', to: 100 });
    expect(fx).toContainEqual({ kind: 'abort', token: first.requests[0]?.token });
    expect(afterSeek.scheduling.inflight.size).toBe(0);

    const resumed = schedule(
      input({ currentTime: 100, tokenSeq: afterSeek.scheduling.tokenSeq, tracks: [track()] }),
    );
    expect(resumed.requests[0]?.seq).toBe(25);
    expect(resumed.effects[0]).toMatchObject({
      kind: 'fetch',
      url: 'https://cdn.example/v/25.m4s',
    });
  });

  it('a late SEGMENT_LOADED after the seek produces no append', () => {
    const first = schedule(input());
    const state = readyStateWithInflight(first.requests);
    const [afterSeek] = reduce(deepFreeze(structuredClone(state)), { type: 'SEEK', to: 100 });
    const [, fx] = reduce(deepFreeze(structuredClone(afterSeek)), {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: 0,
      bytes: new ArrayBuffer(8),
      rtt: 30,
      size: 8,
    });
    expect(fx.filter((e) => e.kind === 'append')).toHaveLength(0);
  });
});

describe('a playhead within the tolerance before a segment boundary', () => {
  // Six-second segments numbered from 1, as in Apple's fMP4 example stream:
  // segment 32 spans 186 to 192 and segment 33 spans 192 to 198. The video
  // frames of a segment start 33 ms after its playlist time.
  const segments: Segment[] = Array.from({ length: 100 }, (_, index) => ({
    seq: index + 1,
    start: index * 6,
    duration: 6,
    url: `https://cdn.example/v/${index + 1}.m4s`,
  }));
  const rendition: Rendition = { ...vodRendition(0), segments };
  const period = vodPeriod(rendition);

  function fetchedAt(
    currentTime: number,
    ranges: TimeRangesSnapshot,
    appended?: ScheduleTrackInput['appended'],
  ): number[] {
    const result = schedule(
      input({
        currentTime,
        duration: 600,
        tracks: [
          track({ rendition, period, ranges, ...(appended !== undefined ? { appended } : {}) }),
        ],
      }),
    );
    return result.requests.map((r) => r.seq);
  }

  it('fetches the segment under the playhead when the next one is buffered and starts too late to cover it', () => {
    // A seek to 191.757 with video buffered from 192.033: 0.276 s ahead,
    // more than the tolerance. The buffer does not cover the playhead, and
    // a browser does not end the seek there.
    const buffered = [
      { start: 0.033333, end: 36.033333 },
      { start: 192.033333, end: 318.033333 },
    ];
    expect(fetchedAt(191.757, buffered)).toEqual([32]);
  });

  it('fetches nothing when the next one is buffered and starts within the tolerance', () => {
    // The audio of the same seek, buffered from 191.785.
    const buffered = [
      { start: 0, end: 35.924 },
      { start: 191.785333, end: 329.662666 },
    ];
    expect(fetchedAt(191.757, buffered)).toEqual([]);
    // Video 0.133 s ahead: the seek moves into it, no fetch fills the gap.
    expect(fetchedAt(191.9, [{ start: 192.033333, end: 318.033333 }])).toEqual([]);
  });

  it('with nothing buffered, fetches the segment under the playhead first, then the next one', () => {
    // The element ends its seek on media at the target. A buffer that
    // starts after it would need a second seek into it.
    expect(fetchedAt(191.757, [])).toEqual([32]);
    expect(fetchedAt(191.999, [])).toEqual([32]);
    // On the boundary itself the playhead is in the next segment.
    expect(fetchedAt(192, [])).toEqual([33]);
    // Segment 32 landed: the run goes on from its end.
    expect(fetchedAt(191.757, [{ start: 186.033333, end: 192.033333 }])).toEqual([33]);
    // Both landed: the buffer covers the playhead and the run goes on.
    expect(fetchedAt(191.757, [{ start: 186.033333, end: 198.033333 }])).toEqual([34]);
  });

  it('with the next segment buffered too far ahead, fetches the one under the playhead', () => {
    // Segment 33 is in the buffer and starts 0.276 s past the playhead.
    expect(fetchedAt(191.757, [{ start: 192.033333, end: 198.033333 }])).toEqual([32]);
  });

  it('does not fetch the segment under the playhead again when the buffer received it', () => {
    // Its media ended short of the playhead. A second fetch brings the same bytes.
    const buffered = [
      { start: 186.033333, end: 191.5 },
      { start: 192.033333, end: 318.033333 },
    ];
    expect(fetchedAt(191.757, buffered)).toEqual([]);
    const received = [{ renditionId: 'v-1', seq: 32 }];
    expect(fetchedAt(191.757, [{ start: 192.033333, end: 318.033333 }], received)).toEqual([]);
  });
});

describe('discontinuities and periods through one path', () => {
  it('a discontinuity crossing applies setTimestampOffset before the append', () => {
    const rendition: Rendition = {
      id: 'v-1',
      bitrate: 1,
      codecs: 'avc1',
      mimeType: 'video/mp4',
      segments: [
        { seq: 0, start: 0, duration: 4, url: 'u0' },
        { seq: 1, start: 4, duration: 4, url: 'u1', discontinuity: true },
      ],
    };
    const result = schedule(
      input({
        tracks: [
          track({ rendition, period: vodPeriod(rendition), ranges: [{ start: 0, end: 4 }] }),
        ],
        bufferGoal: 10,
      }),
    );
    expect(result.requests[0]).toMatchObject({ seq: 1, timestampOffset: 4 });

    const state = readyStateWithInflight(result.requests);
    const bytes = new ArrayBuffer(8);
    const [, fx] = reduce(deepFreeze(structuredClone(state)), {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: 1,
      bytes,
      rtt: 10,
      size: 8,
    });
    expect(fx.slice(0, 2)).toMatchObject([
      { kind: 'setTimestampOffset', sbId: 'sb:video', offset: 4 },
      { kind: 'append', sbId: 'sb:video', data: bytes },
    ]);
  });

  it('a period boundary produces the identical effect sequence', () => {
    const r2: Rendition = {
      id: 'v-1',
      bitrate: 1,
      codecs: 'avc1',
      mimeType: 'video/mp4',
      segments: [{ seq: 1, start: 4, duration: 4, url: 'u1' }],
    };
    const p2: Period = { ...vodPeriod(r2), id: 'p1', start: 4 };
    const result = schedule(
      input({
        tracks: [track({ rendition: r2, period: p2, ranges: [{ start: 0, end: 4 }] })],
        bufferGoal: 10,
      }),
    );
    expect(result.requests[0]).toMatchObject({ seq: 1, timestampOffset: 4 });

    const state = readyStateWithInflight(result.requests);
    const bytes = new ArrayBuffer(8);
    const [, fx] = reduce(deepFreeze(structuredClone(state)), {
      type: 'SEGMENT_LOADED',
      trackId: 'v',
      seq: 1,
      bytes,
      rtt: 10,
      size: 8,
    });
    // Byte-identical to the discontinuity case: one code path.
    expect(fx.slice(0, 2)).toMatchObject([
      { kind: 'setTimestampOffset', sbId: 'sb:video', offset: 4 },
      { kind: 'append', sbId: 'sb:video', data: bytes },
    ]);
  });
});

describe('live window', () => {
  it('segments fallen out of the sliding window are not fetched', () => {
    const rendition = vodRendition(100);
    const result = schedule(
      input({
        currentTime: 10,
        tracks: [track({ rendition, ranges: [] })],
        liveWindow: { start: 40, end: 80 },
      }),
    );
    // Position 10 slid out; scheduling resumes at the window start.
    expect(result.requests[0]?.seq).toBe(10);
    expect((result.requests[0]?.seq ?? 0) * 4).toBeGreaterThanOrEqual(40);
  });

  it('segments beyond the edge are not fetched', () => {
    const rendition = vodRendition(100);
    const result = schedule(
      input({
        currentTime: 76,
        tracks: [track({ rendition, ranges: [{ start: 70, end: 80 }] })],
        liveWindow: { start: 40, end: 81 },
      }),
    );
    // Next would be seq 20 ([80, 84]), which ends past the edge at 81.
    expect(result.effects).toEqual([]);
  });
});

describe('an availability time offset', () => {
  function indexed(extra: Partial<IndexedSegments>): Rendition {
    const segments: IndexedSegments = {
      kind: 'indexed',
      urlTemplate: 'https://cdn.example/v/$Number$.m4s',
      startSeq: 0,
      endSeq: null,
      timescale: 1,
      segmentDuration: 4,
      timeline: null,
      ...extra,
    };
    return { id: 'v-1', bitrate: 1_000_000, codecs: 'avc1', mimeType: 'video/mp4', segments };
  }
  function at(rendition: Rendition) {
    return schedule(
      input({
        currentTime: 76,
        tracks: [
          track({ rendition, period: vodPeriod(rendition), ranges: [{ start: 70, end: 80 }] }),
        ],
        liveWindow: { start: 40, end: 81 },
      }),
    );
  }

  it('fetches a segment that many seconds before its end, and marks it chunked when the server says so', () => {
    // Segment 20 ([80, 84]) ends 3 s past the window end at 81.
    const result = at(indexed({ availabilityOffset: 3, chunked: true }));
    expect(result.requests).toEqual([expect.objectContaining({ seq: 20, chunked: true })]);
  });

  it('never fetches before the segment starts', () => {
    // An offset longer than the segment counts as the segment.
    const rendition = indexed({ availabilityOffset: 10 });
    const result = schedule(
      input({
        currentTime: 76,
        tracks: [
          track({ rendition, period: vodPeriod(rendition), ranges: [{ start: 70, end: 84 }] }),
        ],
        liveWindow: { start: 40, end: 81 },
      }),
    );
    expect(result.effects).toEqual([]);
  });

  it('leaves a complete early segment unmarked', () => {
    const result = at(indexed({ availabilityOffset: 3 }));
    expect(result.requests[0]?.chunked).toBeUndefined();
  });
});

describe('the sink abstraction is real', () => {
  it('drives NullSink and MseSink with identical effect sequences', () => {
    const meta = (seq: number) => ({
      trackId: 'v',
      renditionId: 'v-1',
      contentType: 'video' as const,
      seq,
      start: seq * 4,
      duration: 4,
      isInit: false,
    });

    // Drive a schedule/arrive loop where the only buffer knowledge comes
    // from the Sink interface. Both sinks must produce the same decisions
    // and the same effects, or the scheduler is leaking assumptions.
    function drive(
      ranges: (trackId: string) => TimeRangesSnapshot,
      arrive: (seq: number) => readonly Effect[],
    ) {
      const emitted: Effect[] = [];
      let tokenSeq = 0;
      for (let step = 0; step < 6; step += 1) {
        const result = schedule({
          currentTime: 0,
          bufferGoal: 12,
          tokenSeq,
          tracks: [track({ ranges: ranges('v'), inflight: [] })],
        });
        emitted.push(...result.effects);
        tokenSeq = result.tokenSeq;
        for (const request of result.requests) {
          emitted.push(...arrive(request.seq));
        }
      }
      return emitted;
    }

    const nullSink = createNullSink('video', 'sb:video');
    const nullEffects = drive(
      (trackId) => nullSink.ranges(trackId),
      (seq) => {
        const fx = nullSink.accept('v', new ArrayBuffer(4), meta(seq));
        nullSink.settle();
        return fx;
      },
    );

    let mseLedger: TimeRangesSnapshot = [];
    const mseSink = createMseSink('video', { buffered: () => mseLedger });
    const mseEffects = drive(
      (trackId) => mseSink.ranges(trackId),
      (seq) => {
        const fx = mseSink.accept('v', new ArrayBuffer(4), meta(seq));
        // What the browser would report after the append lands.
        mseLedger = [{ start: 0, end: (seq + 1) * 4 }];
        return fx;
      },
    );

    expect(mseEffects).toEqual(nullEffects);
    expect(nullEffects.filter((e) => e.kind === 'fetch')).toHaveLength(3);
    expect(nullEffects.filter((e) => e.kind === 'append')).toHaveLength(3);
  });

  it('NullSink and MseSink return the same effect shapes for accept and clear', () => {
    const nullSink = createNullSink('video', 'sb:video');
    const mseSink = createMseSink('video', { buffered: () => [] });
    const bytes = new ArrayBuffer(4);
    const meta = {
      trackId: 'v',
      renditionId: 'v-1',
      contentType: 'video' as const,
      seq: 0,
      start: 0,
      duration: 4,
      isInit: false,
    };
    expect(nullSink.accept('v', bytes, meta)).toEqual(mseSink.accept('v', bytes, meta));
    expect(nullSink.clear('v', 0, 2)).toEqual(mseSink.clear('v', 0, 2));
  });
});

describe('low-latency parts', () => {
  /** Segment 0 whole, then segment 1 as four 1 s parts (the first independent), then a hint. */
  function partRendition(id = 'v-1'): Rendition {
    const parts = [0, 1, 2, 3].map((p) => ({
      seq: 1 + p / 1000,
      start: 4 + p,
      duration: 1,
      url: `https://cdn.example/${id}/1.${p}.m4s`,
      independent: p === 0,
    }));
    const hint = {
      seq: 2,
      start: 8,
      duration: 1,
      url: `https://cdn.example/${id}/2.0.m4s`,
      independent: false,
      preload: true,
    };
    const segments = [
      { seq: 0, start: 0, duration: 4, url: `https://cdn.example/${id}/0.m4s` },
      ...parts,
      hint,
    ];
    return { id, bitrate: 1_000_000, codecs: 'avc1', mimeType: 'video/mp4', segments };
  }

  function partTrack(overrides: Partial<ScheduleTrackInput> = {}): ScheduleTrackInput {
    const rendition = overrides.rendition ?? partRendition();
    return { ...track({ rendition, period: vodPeriod(rendition) }), ...overrides };
  }

  it('starts a rendition at its latest independent part, not mid-run', () => {
    // The playhead starts at 6.5 s, inside part 1.002.
    const result = schedule(
      input({ currentTime: 6.5, liveWindow: { start: 0, end: 8 }, tracks: [partTrack()] }),
    );
    expect(result.requests.map((r) => r.seq)).toEqual([1]);
  });

  it('continues part by part once the run started, over media another rendition buffered', () => {
    // A switch: the old rendition buffered to 7 s; the new one received part 1.000 only.
    const result = schedule(
      input({
        currentTime: 6.5,
        liveWindow: { start: 0, end: 8 },
        tracks: [
          partTrack({
            ranges: [{ start: 0, end: 7 }],
            appended: [{ renditionId: 'v-1', seq: 1 }],
          }),
        ],
      }),
    );
    expect(result.requests.map((r) => r.seq)).toEqual([1.001]);
  });

  it('a part that follows one this rendition received is fetched as it comes', () => {
    const result = schedule(
      input({
        currentTime: 6.5,
        liveWindow: { start: 0, end: 8 },
        tracks: [
          partTrack({
            ranges: [{ start: 0, end: 7 }],
            appended: [
              { renditionId: 'v-1', seq: 1.001 },
              { renditionId: 'v-1', seq: 1.002 },
            ],
          }),
        ],
      }),
    );
    expect(result.requests.map((r) => r.seq)).toEqual([1.003]);
  });

  it('fetches the preload hint past the window end, and marks the request', () => {
    const result = schedule(
      input({
        currentTime: 6.5,
        liveWindow: { start: 0, end: 8 },
        tracks: [
          partTrack({
            ranges: [{ start: 0, end: 8 }],
            appended: [{ renditionId: 'v-1', seq: 1.003 }],
          }),
        ],
      }),
    );
    expect(result.requests).toEqual([expect.objectContaining({ seq: 2, preload: true })]);
  });

  it('never fetches a part that is past the window end and not a hint', () => {
    const rendition = partRendition();
    const segments = (rendition.segments as readonly Segment[]).map(
      ({ preload: _hint, ...entry }) => entry,
    );
    const result = schedule(
      input({
        currentTime: 6.5,
        liveWindow: { start: 0, end: 8 },
        tracks: [
          partTrack({
            rendition: { ...rendition, segments },
            ranges: [{ start: 0, end: 8 }],
            appended: [{ renditionId: 'v-1', seq: 1.003 }],
          }),
        ],
      }),
    );
    expect(result.requests).toEqual([]);
  });
});
