import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAttributeList } from '../../../src/protocols/hls-cmaf/lexer.js';
import {
  mergePlaylist,
  normalizeAvcCodec,
  parse,
  parseMediaPlaylist,
} from '../../../src/protocols/hls-cmaf/parse.js';

const FIXTURES = join(import.meta.dirname, '../../fixtures/manifests');
const BASE = 'https://cdn.example/path/master.m3u8';

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf8');
}

describe('golden corpus: every fixture parses to a stable IR', () => {
  const corpus = readdirSync(FIXTURES)
    .filter((name) => name.endsWith('.m3u8') && !name.startsWith('malformed-'))
    .sort();

  it('the corpus meets the fifteen-fixture bar', () => {
    expect(readdirSync(FIXTURES).filter((n) => n.endsWith('.m3u8')).length).toBeGreaterThanOrEqual(
      15,
    );
  });

  for (const name of corpus) {
    it(`${name} parses to a stable IR`, () => {
      const result = parse(fixture(name), BASE);
      expect(result.error).toBeNull();
      expect(result.presentation).toMatchSnapshot();
    });
  }
});

describe('muxed transport-stream variants', () => {
  function videoCodecs(name: string): Array<string | null> {
    const presentation = parse(fixture(name), BASE).presentation;
    const track = presentation?.periods[0]?.tracks.find((t) => t.contentType === 'video');
    return (track?.renditions ?? []).map((r) => r.codecs);
  }

  it('drops the audio-only STREAM-INF instead of opening a codec-less video buffer', () => {
    // Apple's bipbop lists an audio-only variant at the lowest bandwidth. It
    // must not survive as a video rendition: the no-abr default picks the
    // lowest bitrate, and a null codec opens a bare `video/mp4` SourceBuffer
    // that Chrome refuses.
    const codecs = videoCodecs('apple-bipbop-basic-master.m3u8');
    expect(codecs.length).toBeGreaterThan(0);
    expect(codecs).not.toContain(null);
  });

  it('carries both the video and muxed audio codec so the buffer declares both', () => {
    // No EXT-X-MEDIA audio group means the audio rides in the same segments,
    // so the transmux emits one fMP4 with two tracks and the buffer type must
    // name both codecs.
    for (const codec of videoCodecs('apple-bipbop-basic-master.m3u8')) {
      expect(codec).toMatch(/^avc1\.[0-9a-f]+, mp4a\.40\.2$/);
    }
  });

  it('promotes an all-audio STREAM-INF set to an audio track, not an empty video one', () => {
    // A radio or DVR audio stream lists only audio STREAM-INFs. Dropping them
    // as "not video" would leave nothing playable; they are the presentation.
    const presentation = parse(fixture('edge-audio-only-master.m3u8'), BASE).presentation;
    const tracks = presentation?.periods[0]?.tracks ?? [];
    expect(tracks.map((t) => t.contentType)).toEqual(['audio']);
    const audio = tracks[0];
    expect(audio?.renditions.map((r) => r.bitrate)).toEqual([192000, 96000]);
    expect(audio?.renditions.every((r) => r.codecs === 'mp4a.40.2')).toBe(true);
  });

  it('reads a bare packed-audio media playlist as an audio track', () => {
    // No master, no CODECS: a .aac segment set is a packed-audio presentation,
    // so the buffer must be audio/mp4, not a video buffer that rejects the AAC.
    const presentation = parse(fixture('edge-packed-audio-media.m3u8'), BASE).presentation;
    const track = presentation?.periods[0]?.tracks[0];
    expect(track?.contentType).toBe('audio');
    expect(track?.mimeType).toBe('audio/mp4');
    expect(
      Array.isArray(track?.renditions[0]?.segments) && track.renditions[0].segments.length,
    ).toBe(3);
  });

  it('normalizes legacy decimal AVC codecs on muxed variants', () => {
    // Unified's Tears of Steel declares avc1.66.30 (decimal). It must reach
    // the buffer as hex, paired with its muxed audio codec.
    const codecs = videoCodecs('unified-tears-master.m3u8');
    expect(codecs).not.toContain(null);
    expect(codecs).toContain('avc1.42001e, mp4a.40.2');
    expect(codecs.some((c) => c?.includes('.'))).toBe(true);
    expect(codecs.join(' ')).not.toMatch(/avc1\.\d+\.\d+/);
  });
});

describe('attribute lists', () => {
  it('quoted values containing commas survive', () => {
    const attrs = parseAttributeList(
      'TYPE=AUDIO,GROUP-ID="aud",NAME="Suisse, Romande",CODECS="avc1.64001f,mp4a.40.2",DEFAULT=YES',
    );
    expect(attrs.NAME).toBe('Suisse, Romande');
    expect(attrs.CODECS).toBe('avc1.64001f,mp4a.40.2');
    expect(attrs.DEFAULT).toBe('YES');
  });

  it('the quoted-comma fixture keeps the display name intact end to end', () => {
    const result = parse(fixture('edge-quoted-commas.m3u8'), BASE);
    const audio = result.presentation?.periods[0]?.tracks.find((t) => t.contentType === 'audio');
    expect(audio?.id).toBe('aud:Suisse, Romande');
  });
});

describe('byteranges', () => {
  it('explicit offsets, continuation, and the MAP byterange all resolve', () => {
    const result = parseMediaPlaylist(fixture('edge-byterange.m3u8'), BASE);
    expect(result.error).toBeNull();
    const playlist = result.playlist;
    expect(playlist?.init).toEqual({
      url: 'https://cdn.example/path/all.mp4',
      byteRange: { start: 0, end: 719 },
    });
    expect(playlist?.segments.map((s) => s.byteRange)).toEqual([
      { start: 720, end: 100_719 },
      // No offset: continues from the previous range's end.
      { start: 100_720, end: 190_719 },
      { start: 300_000, end: 349_999 },
    ]);
  });
});

describe('discontinuities', () => {
  it('the segment after EXT-X-DISCONTINUITY carries the flag', () => {
    const result = parseMediaPlaylist(fixture('edge-discontinuity.m3u8'), BASE);
    expect(result.playlist?.segments.map((s) => s.discontinuity === true)).toEqual([
      false,
      false,
      true,
      false,
    ]);
    expect(result.playlist?.segments[2]?.start).toBe(8);
  });
});

describe('the coupling table', () => {
  it('multi-audio-group variants map each rendition to its group', () => {
    const result = parse(fixture('edge-multi-audio-groups.m3u8'), BASE);
    expect(result.presentation?.couplings).toEqual([
      { renditionId: 'v-800000', requires: { audio: 'aac-lo' } },
      { renditionId: 'v-2500000', requires: { audio: 'aac-hi' } },
      { renditionId: 'v-5000000', requires: { audio: 'aac-hi' } },
    ]);
    const audioTracks = result.presentation?.periods[0]?.tracks.filter(
      (t) => t.contentType === 'audio',
    );
    expect(audioTracks?.map((t) => t.id)).toEqual(['aac-lo:Stereo', 'aac-hi:Surround']);
  });

  it('audio and subtitles of one group name keep separate ids', () => {
    const media = (type: string, rest: string) =>
      `#EXT-X-MEDIA:TYPE=${type},GROUP-ID="main",NAME="English",LANGUAGE="en",${rest}`;
    const result = parse(
      [
        '#EXTM3U',
        media('AUDIO', 'DEFAULT=YES,URI="audio.m3u8"'),
        media('SUBTITLES', 'URI="subtitles.m3u8"'),
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="main",SUBTITLES="main"',
        'video.m3u8',
      ].join('\n'),
      BASE,
    );
    const tracks = result.presentation?.periods[0]?.tracks ?? [];
    expect(tracks.map((t) => [t.contentType, t.id, t.renditions[0]?.id])).toEqual([
      ['video', 'video-main', 'v-800000'],
      ['audio', 'main:English', 'main:English'],
      ['text', 'main:English:text', 'main:English:text'],
    ]);
  });

  it('a real SRG SSR master couples audio and subtitles per variant', () => {
    const result = parse(fixture('srgssr-rts-vod-master.m3u8'), BASE);
    expect(result.error).toBeNull();
    const coupling = result.presentation?.couplings[0];
    expect(coupling?.requires).toEqual({ audio: 'audio0', text: 'subs0' });
    const kinds = result.presentation?.periods[0]?.tracks.map((t) => t.contentType);
    expect(kinds).toContain('video');
    expect(kinds).toContain('audio');
    expect(kinds).toContain('text');
  });
});

describe('one soundtrack in several audio groups', () => {
  function audioTracks(text: string) {
    const presentation = parse(text, BASE).presentation;
    return presentation?.periods[0]?.tracks.filter((t) => t.contentType === 'audio') ?? [];
  }

  it('Apple advanced example: one English track with an AAC, an AC-3, and an E-AC-3 encoding', () => {
    const tracks = audioTracks(fixture('apple-advanced-fmp4-master.m3u8'));
    expect(tracks).toHaveLength(1);
    const [english] = tracks;
    expect(english).toMatchObject({
      id: 'aud1:English',
      lang: 'en',
      name: 'English',
      role: 'main',
    });
    expect(english?.renditions.map((r) => [r.id, r.codecs, r.channels])).toEqual([
      ['aud1:English', 'mp4a.40.2', 2],
      ['aud2:English', 'ac-3', 6],
      ['aud3:English', 'ec-3', 6],
    ]);
  });

  const master = (...media: string[]) =>
    [
      '#EXTM3U',
      ...media,
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aac"',
      'v.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,CODECS="avc1.64001f,ec-3",AUDIO="ec3"',
      'v.m3u8',
    ].join('\n');

  it('renditions that differ in more than URI and CHANNELS stay distinct tracks', () => {
    const tracks = audioTracks(
      master(
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="en.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English AD",LANGUAGE="en",CHARACTERISTICS="public.accessibility.describes-video",URI="ad.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="ec3",NAME="English",LANGUAGE="en",DEFAULT=YES,CHANNELS="6",URI="en-ec3.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="ec3",NAME="English AD",LANGUAGE="en",URI="ad-ec3.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="ec3",NAME="Deutsch",LANGUAGE="de",URI="de-ec3.m3u8"',
      ),
    );
    expect(tracks.map((t) => [t.id, t.renditions.map((r) => r.id)])).toEqual([
      ['aac:English', ['aac:English', 'ec3:English']],
      ['aac:English AD', ['aac:English AD']],
      // The AD twin lost its CHARACTERISTICS: not the same rendition.
      ['ec3:English AD', ['ec3:English AD']],
      ['ec3:Deutsch', ['ec3:Deutsch']],
    ]);
  });

  it('two members of one group stay two tracks', () => {
    const tracks = audioTracks(
      master(
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",CHANNELS="2",URI="en.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",CHANNELS="6",URI="en-51.m3u8"',
      ),
    );
    expect(tracks.map((t) => t.renditions.map((r) => r.channels))).toEqual([[2], [6]]);
  });

  it('CHANNELS carries the count and the object coding', () => {
    const tracks = audioTracks(
      master(
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Stereo",CHANNELS="2/-",URI="a.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="ec3",NAME="Atmos",CHANNELS="16/JOC",URI="b.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="ec3",NAME="Unknown",URI="c.m3u8"',
      ),
    );
    expect(tracks.map((t) => [t.renditions[0]?.channels, t.renditions[0]?.audioObjects])).toEqual([
      [2, undefined],
      [16, 'JOC'],
      [undefined, undefined],
    ]);
  });
});

describe('variants with the same BANDWIDTH', () => {
  it('all stay renditions, with distinct ids', () => {
    const presentation = parse(
      [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f"',
        'avc.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="hvc1.1.6.L93.B0"',
        'hevc.m3u8',
      ].join('\n'),
      BASE,
    ).presentation;
    const renditions = presentation?.periods[0]?.tracks[0]?.renditions ?? [];
    expect(renditions.map((r) => [r.id, r.codecs])).toEqual([
      ['v-2000000', 'avc1.64001f'],
      ['v-2000000-1', 'hvc1.1.6.L93.B0'],
    ]);
  });

  it('a backup copy of a variant, the same but for its URI, is left out', () => {
    // RFC 8216 §6.2.3 redundant streams.
    const presentation = parse(
      [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.64001f"',
        'https://a.example/v.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.64001f"',
        'https://b.example/v.m3u8',
      ].join('\n'),
      BASE,
    ).presentation;
    const renditions = presentation?.periods[0]?.tracks[0]?.renditions ?? [];
    expect(renditions.map((r) => r.playlistUrl)).toEqual(['https://a.example/v.m3u8']);
  });
});

describe('protection descriptors, before any DRM stage exists', () => {
  it('EXT-X-KEY METHOD=AES-128 keys the segments that follow, and is not DRM', () => {
    const result = parseMediaPlaylist(fixture('srgssr-rsi-style-media.m3u8'), BASE);
    // Full-segment encryption is a decrypt transform's job, never EME's.
    expect(result.playlist?.protection).toBeNull();
    for (const segment of result.playlist?.segments ?? []) {
      expect(segment.key).toEqual({
        method: 'AES-128',
        uri: 'https://keys.rsi.ch/key?id=abc,def',
        iv: '00000000000000000000000000000001',
      });
    }
  });

  it('a key line applies until the next one; NONE ends it; no IV means the sequence number', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:10',
      '#EXT-X-MEDIA-SEQUENCE:7',
      '#EXT-X-KEY:METHOD=AES-128,URI="k1.bin"',
      '#EXTINF:10,',
      'a.ts',
      '#EXTINF:10,',
      'b.ts',
      '#EXT-X-KEY:METHOD=AES-128,URI="k2.bin",IV=0x1F',
      '#EXTINF:10,',
      'c.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:10,',
      'd.ts',
    ].join('\n');
    const segments = parseMediaPlaylist(text, 'https://cdn.example/p/x.m3u8').playlist?.segments;
    expect(segments?.map((s) => s.key)).toEqual([
      { method: 'AES-128', uri: 'https://cdn.example/p/k1.bin' },
      { method: 'AES-128', uri: 'https://cdn.example/p/k1.bin' },
      {
        method: 'AES-128',
        uri: 'https://cdn.example/p/k2.bin',
        iv: '0000000000000000000000000000001f',
      },
      undefined,
    ]);
  });

  it('EXT-X-SESSION-KEY protects the tracks of a multivariant playlist', () => {
    const result = parse(fixture('edge-session-key.m3u8'), BASE);
    const video = result.presentation?.periods[0]?.tracks[0];
    expect(video?.protection?.schemes[0]).toMatchObject({
      scheme: 'sample-aes',
      licenseUrl: 'skd://key42',
      systemId: 'com.apple.streamingkeydelivery',
    });
  });
});

describe('malformed manifests fail with values, never throws', () => {
  for (const name of [
    'malformed-no-extm3u.m3u8',
    'malformed-uri-without-extinf.m3u8',
    'malformed-empty-master.m3u8',
  ]) {
    it(`${name} yields a MatteboxError`, () => {
      const result = parse(fixture(name), BASE);
      expect(result.presentation).toBeNull();
      expect(result.error?.category).toBe('manifest');
      expect(['MANIFEST_PARSE_FAILED', 'MANIFEST_EMPTY']).toContain(result.error?.code);
    });
  }
});

describe('URL resolution at parse time', () => {
  it('every URL in the IR is absolute', () => {
    const result = parse(fixture('srgssr-rts-vod-master.m3u8'), BASE);
    for (const period of result.presentation?.periods ?? []) {
      for (const track of period.tracks) {
        for (const rendition of track.renditions) {
          expect(rendition.playlistUrl).toMatch(/^https:\/\//);
        }
      }
    }
  });

  it('merging a media playlist fills segments, init, duration, and liveness', () => {
    const master = parse(fixture('srgssr-srf-style-master.m3u8'), BASE);
    const media = parseMediaPlaylist(
      fixture('srgssr-rsi-style-media.m3u8'),
      'https://cdn.example/path/index-f1-v1.m3u8',
    );
    const presentation = master.presentation;
    const playlist = media.playlist;
    if (presentation === null || playlist === null) throw new Error('fixture failure');

    const merged = mergePlaylist(presentation, 'v-1328485', playlist);
    expect(merged.isLive).toBe(false);
    expect(merged.duration).toBeCloseTo(16.52);
    const rendition = merged.periods[0]?.tracks[0]?.renditions.find((r) => r.id === 'v-1328485');
    expect(Array.isArray(rendition?.segments) && rendition.segments.length).toBe(3);
    expect(rendition?.init?.url).toBe('https://cdn.example/path/init.mp4');
    expect(rendition?.segments).toMatchSnapshot();
    // The original presentation is untouched.
    const original = presentation.periods[0]?.tracks[0]?.renditions.find(
      (r) => r.id === 'v-1328485',
    );
    expect(Array.isArray(original?.segments) && original.segments.length).toBe(0);
  });
});

describe('live: a sliding window keeps one absolute timeline across reloads', () => {
  function window(firstSeq: number, count: number, dur = 10) {
    const segments = Array.from({ length: count }, (_, i) => ({
      seq: firstSeq + i,
      start: i * dur,
      duration: dur,
      url: `https://cdn.example/seg-${firstSeq + i}.ts`,
    }));
    return {
      segments,
      init: null,
      targetDuration: dur,
      mediaSequence: firstSeq,
      endlist: false,
      playlistType: null,
      protection: null,
    };
  }
  const base = {
    id: 'x',
    isLive: true,
    periods: [
      {
        id: 'p0',
        start: 0,
        tracks: [
          {
            id: 'video-main',
            contentType: 'video' as const,
            mimeType: 'video/mp4',
            protection: null,
            renditions: [
              { id: 'v', bitrate: 1, codecs: 'avc1.42c00d', mimeType: 'video/mp4', segments: [] },
            ],
          },
        ],
      },
    ],
    couplings: [],
  };

  function startOf(p: ReturnType<typeof mergePlaylist>, seq: number): number | undefined {
    const segs = p.periods[0]?.tracks[0]?.renditions[0]?.segments;
    if (!Array.isArray(segs)) return undefined;
    return segs.find((s) => s.seq === seq)?.start;
  }

  it('rebases each refreshed window so a shared segment keeps its start and the edge advances', () => {
    const w1 = mergePlaylist(
      base as unknown as Parameters<typeof mergePlaylist>[0],
      'v',
      window(100, 5),
    );
    // First window is 0-based: seq100 at 0 ... seq104 at 40.
    expect(startOf(w1, 100)).toBe(0);
    expect(startOf(w1, 104)).toBe(40);

    // The window slides by one segment. A naive re-parse would put seq101 back
    // at 0 and cap the newest segment's start at 40 again, so the buffer could
    // never advance past 40 and playback would stall.
    const w2 = mergePlaylist(w1, 'v', window(101, 5));
    expect(startOf(w2, 101)).toBe(10); // shared seq keeps its absolute start
    expect(startOf(w2, 105)).toBe(50); // the live edge advances past the old max

    // A third slide keeps advancing on the same timeline.
    const w3 = mergePlaylist(w2, 'v', window(102, 5));
    expect(startOf(w3, 102)).toBe(20);
    expect(startOf(w3, 106)).toBe(60);
  });
});

describe('legacy AVC codec normalization', () => {
  it('rewrites the decimal avc1 form to hex so Chrome accepts it', () => {
    expect(normalizeAvcCodec('avc1.66.30')).toBe('avc1.42001e');
    expect(normalizeAvcCodec('avc1.77.31')).toBe('avc1.4d001f');
    expect(normalizeAvcCodec('avc1.100.40')).toBe('avc1.640028');
  });
  it('leaves an already-hex codec and non-AVC codecs untouched', () => {
    expect(normalizeAvcCodec('avc1.4d4015')).toBe('avc1.4d4015');
    expect(normalizeAvcCodec('mp4a.40.2')).toBe('mp4a.40.2');
    expect(normalizeAvcCodec('hvc1.1.6.L93.B0')).toBe('hvc1.1.6.L93.B0');
  });
});

describe('rendition characteristics and forced subtitles', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,CHARACTERISTICS="public.original-content",URI="en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English AD",LANGUAGE="en",AUTOSELECT=YES,CHARACTERISTICS="public.accessibility.describes-video, public.machine-generated",FORCED=YES,URI="en-ad.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",LANGUAGE="en",AUTOSELECT=YES,URI="en.vtt.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English forced",LANGUAGE="en",AUTOSELECT=YES,FORCED=YES,URI="en-forced.vtt.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="a",SUBTITLES="s"',
    'v.m3u8',
  ].join('\n');

  function track(id: string) {
    const result = parse(master, BASE);
    expect(result.error).toBeNull();
    return result.presentation?.periods[0]?.tracks.find((t) => t.id === id);
  }

  it('keeps every CHARACTERISTICS tag, trimmed, in order', () => {
    expect(track('a:English')?.characteristics).toEqual(['public.original-content']);
    expect(track('a:English AD')?.characteristics).toEqual([
      'public.accessibility.describes-video',
      'public.machine-generated',
    ]);
    expect(track('s:English')?.characteristics).toBeUndefined();
  });

  it('marks FORCED=YES subtitles forced, and ignores FORCED on audio', () => {
    expect(track('s:English forced')?.forced).toBe(true);
    expect(track('s:English')?.forced).toBeUndefined();
    // RFC 8216bis §4.4.6.1: FORCED must not appear unless TYPE is SUBTITLES.
    expect(track('a:English AD')?.forced).toBeUndefined();
  });
});

describe('closed captions', () => {
  it('turns CLOSED-CAPTIONS renditions into caption tracks with no segments', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="English",LANGUAGE="en",INSTREAM-ID="CC1"',
      '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="Español",LANGUAGE="es",INSTREAM-ID="CC3",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog"',
      '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="708",LANGUAGE="en",INSTREAM-ID="SERVICE1"',
      '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="none",INSTREAM-ID="SERVICE64"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.4d401f,mp4a.40.2",CLOSED-CAPTIONS="cc"',
      'v.m3u8',
    ].join('\n');
    const result = parse(master, BASE);
    expect(result.error).toBeNull();
    const captions = result.presentation?.periods[0]?.tracks.filter((t) => t.role === 'caption');
    expect(captions).toEqual([
      {
        id: 'cc:English',
        contentType: 'text',
        mimeType: 'application/cea-608',
        name: 'English',
        protection: null,
        lang: 'en',
        role: 'caption',
        instreamId: 'CC1',
        renditions: [],
      },
      {
        id: 'cc:Español',
        contentType: 'text',
        mimeType: 'application/cea-608',
        name: 'Español',
        protection: null,
        lang: 'es',
        role: 'caption',
        characteristics: ['public.accessibility.transcribes-spoken-dialog'],
        instreamId: 'CC3',
        renditions: [],
      },
      {
        id: 'cc:708',
        contentType: 'text',
        mimeType: 'application/cea-708',
        name: '708',
        protection: null,
        lang: 'en',
        role: 'caption',
        instreamId: 'SERVICE1',
        renditions: [],
      },
    ]);
  });
});

describe('video range', () => {
  it('reads VIDEO-RANGE, and takes a Dolby Vision codec without it as PQ', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS="avc1.640028",VIDEO-RANGE=SDR',
      'sdr.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000,CODECS="hvc1.2.4.L150.B0",VIDEO-RANGE=PQ',
      'pq.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000,CODECS="hvc1.2.4.L150.B0",VIDEO-RANGE=HLG',
      'hlg.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000,CODECS="dvh1.05.06"',
      'dv.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000,CODECS="avc1.640028"',
      'plain.m3u8',
    ].join('\n');
    const video = parse(master, BASE).presentation?.periods[0]?.tracks.find(
      (t) => t.contentType === 'video',
    );
    expect(video?.renditions.map((r) => r.videoRange)).toEqual([
      'SDR',
      'PQ',
      'HLG',
      'PQ',
      undefined,
    ]);
  });
});

describe('projection', () => {
  it('reads PROJ-EQUI and PROJ-HEQU from the preferred entry of REQ-VIDEO-LAYOUT', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS="avc1.640028",REQ-VIDEO-LAYOUT="CH-MONO/PROJ-EQUI"',
      'equi.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000,CODECS="avc1.640028",REQ-VIDEO-LAYOUT="PROJ-HEQU/CH-STEREO,CH-MONO"',
      'hequ.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000,CODECS="avc1.640028",REQ-VIDEO-LAYOUT="CH-STEREO,PROJ-EQUI"',
      'later.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000,CODECS="avc1.640028"',
      'flat.m3u8',
    ].join('\n');
    const video = parse(master, BASE).presentation?.periods[0]?.tracks.find(
      (t) => t.contentType === 'video',
    );
    expect(video?.renditions.map((r) => r.projection)).toEqual([
      'equirectangular',
      'half-equirectangular',
      undefined,
      undefined,
    ]);
  });
});

describe('subtitles in fMP4', () => {
  it('types a subtitle group as application/mp4 with the stpp codec the variants name', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="imsc",NAME="English",LANGUAGE="en",URI="subs.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="vtt",NAME="English",LANGUAGE="en",URI="vtt.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="stpp.ttml.im1t,avc1.4d401f,mp4a.40.2",SUBTITLES="imsc"',
      'v.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=800001,CODECS="avc1.4d401f,mp4a.40.2",SUBTITLES="vtt"',
      'v.m3u8',
    ].join('\n');
    const tracks = parse(master, BASE).presentation?.periods[0]?.tracks ?? [];
    const imsc = tracks.find((t) => t.id === 'imsc:English');
    expect([imsc?.mimeType, imsc?.renditions[0]?.codecs]).toEqual([
      'application/mp4',
      'stpp.ttml.im1t',
    ]);
    expect(tracks.find((t) => t.id === 'vtt:English')?.mimeType).toBe('text/vtt');
    // The text codec never reaches the SourceBuffer type, whatever its place.
    const video = tracks.find((t) => t.contentType === 'video');
    expect(video?.renditions.map((r) => r.codecs)).toEqual([
      'avc1.4d401f, mp4a.40.2',
      'avc1.4d401f, mp4a.40.2',
    ]);
  });
});

describe('date ranges', () => {
  const playlist = () => {
    const result = parseMediaPlaylist(fixture('edge-daterange-media.m3u8'), BASE);
    expect(result.error).toBeNull();
    return result.playlist?.dateRanges ?? [];
  };

  it('maps START-DATE, END-DATE, and DURATION through the program date time', () => {
    const ranges = playlist();
    expect(ranges.map((r) => [r.id, r.start, r.end ?? null])).toEqual([
      ['program', 0, 30],
      ['splice-6FFFFFF0', 10, 69.5],
      ['ad-break', 20, null],
    ]);
  });

  it('merges a later tag with the same ID: it adds attributes and keeps the first start', () => {
    const splice = playlist().find((r) => r.id === 'splice-6FFFFFF0');
    expect(splice?.attributes['SCTE35-OUT']).toMatch(/^0xFC002F/);
    expect(splice?.attributes['SCTE35-IN']).toMatch(/^0xFC002A/);
    expect(splice?.plannedEnd).toBeCloseTo(69.993, 3);
  });

  it('keeps every attribute of an interstitial as written', () => {
    const ad = playlist().find((r) => r.id === 'ad-break');
    expect(ad?.attributes).toMatchObject({
      CLASS: 'com.apple.hls.interstitial',
      'X-ASSET-URI': 'https://ads.example/ad.m3u8',
      CUE: 'PRE',
    });
  });

  it('a playlist without a program date time yields none', () => {
    const text = fixture('edge-daterange-media.m3u8').replace(/#EXT-X-PROGRAM-DATE-TIME.*\n/, '');
    expect(parseMediaPlaylist(text, BASE).playlist?.dateRanges).toEqual([]);
  });
  const cues = (lines: readonly string[]) => {
    const text = ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:10', ...lines].join(
      '\n',
    );
    const result = parseMediaPlaylist(text, BASE);
    expect(result.error).toBeNull();
    return result.playlist?.dateRanges ?? [];
  };
  const segments = (n: number) =>
    Array.from({ length: n }, (_, i) => [`#EXTINF:4,`, `s${i}.m4s`]).flat();

  it('turns a cue-out and its cue-in into one date range, named by the segment', () => {
    const ranges = cues([
      ...segments(2),
      '#EXT-OATCLS-SCTE35:/DAhAAAAAAAAAP/wEAUAAAHAf+9/fgAg9YDAAAAAAAA25aoh',
      '#EXT-X-CUE-OUT:DURATION=8',
      ...segments(2),
      '#EXT-X-CUE-IN',
      ...segments(1),
    ]);
    expect(ranges).toHaveLength(1);
    expect(ranges[0]).toMatchObject({ id: 'cue-out-12', start: 8, end: 16, plannedEnd: 16 });
    expect(ranges[0]?.attributes['CUE-OUT']).toBe('8');
    // The base64 section becomes the hexadecimal sequence a date range carries.
    expect(ranges[0]?.attributes['SCTE35-OUT']).toMatch(/^0xfc30/);
  });

  it('a cue-out without its cue-in yet spans its duration, and needs no program date time', () => {
    const ranges = cues([...segments(1), '#EXT-X-CUE-OUT:30', ...segments(2)]);
    expect(ranges.map((r) => [r.id, r.start, r.end])).toEqual([['cue-out-11', 4, 34]]);
    expect(Number.isNaN(ranges[0]?.startDate)).toBe(true);
  });
});

describe('variant bitrates and supplemental codecs', () => {
  it('reads AVERAGE-BANDWIDTH and SUPPLEMENTAL-CODECS onto the video rendition', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=9000000,AVERAGE-BANDWIDTH=7000000,CODECS="hvc1.2.4.L123.B0",SUPPLEMENTAL-CODECS="dvh1.08.07/db4h",VIDEO-RANGE=HLG,RESOLUTION=1920x1080',
      'dv.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000000,CODECS="avc1.640028",RESOLUTION=1920x1080',
      'avc.m3u8',
    ].join('\n');
    const video = parse(text, BASE).presentation?.periods[0]?.tracks.find(
      (t) => t.contentType === 'video',
    );
    expect(
      video?.renditions.map((r) => [
        r.bitrate,
        r.averageBitrate,
        r.supplementalCodecs,
        r.videoRange,
      ]),
    ).toEqual([
      [9_000_000, 7_000_000, 'dvh1.08.07/db4h', 'HLG'],
      [4_000_000, undefined, undefined, undefined],
    ]);
  });
});
