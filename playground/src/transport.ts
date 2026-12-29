/**
 * The transport bar under the video, in two rows. The first is transport:
 * play/pause, a scrub bar over the element's seekable range, volume, and
 * the way back to the live edge. The second is about the picture: the
 * viewport and the decoded frame, the audio and subtitle menus, the
 * playback rate, and the display settings. A diagnostic surface, not a
 * player skin: its point is to show where the playhead is in wall clock
 * time on a DVR stream, which the native control bar never does.
 *
 * Time and seeking come from the element, per the element-stays-native
 * rule. The engine supplies only what the element cannot: the live edge and
 * latency (`engine.live`) and the wall clock conversion (`engine.pdt`). A
 * stream without a date anchor shows presentation seconds, so the two cases
 * are visibly different.
 */
import type { Mattebox, Track } from '../../src/index.js';
import { collapseGroups, trackName } from './dock.js';
import { setChildren } from './html.js';
import type { ThumbnailsView } from './thumb.js';
import { paintThumb } from './thumb.js';

const CONTROLS_KEY = 'mattebox-playground:native-controls';
const VIEWPORT_KEY = 'mattebox-playground:viewport';
/** Viewport widths on offer. The card keeps 16:9, so the width is the whole choice. */
const VIEWPORTS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'fit', label: 'fit width' },
  { value: '1280', label: '1280 × 720' },
  { value: '960', label: '960 × 540' },
  { value: '854', label: '854 × 480' },
  { value: '640', label: '640 × 360' },
  { value: '426', label: '426 × 240' },
];
/** The playback rates offered. The element clamps nothing here; these are the ones worth checking. */
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
/** The slider resolution: enough for a 2-hour DVR window to seek by the second. */
const STEPS = 10_000;

interface LiveView {
  readonly edge: number | null;
  readonly latency: number | null;
  readonly atEdge: boolean;
  seekToEdge(): void;
}
interface PdtView {
  toWallClock(presentationTime: number): number | null;
}
interface TrickView {
  readonly available: boolean;
  readonly rate: number;
  setRate(rate: number): void;
  scrubStart(): void;
  scrubTo(time: number): void;
  scrubEnd(time?: number): void;
  frameAt(time: number, options?: { width?: number }): Promise<ImageBitmap | null>;
}
/** The scan rates the menu offers: rewind, normal, fast forward. Scans start past 2x either way. */
const SCAN_RATES = [-8, -4, 1, 4, 8];
interface ChapterView {
  readonly id: string;
  readonly start: number;
  readonly title: string;
  readonly image?: { readonly url: string };
}
interface ChaptersView {
  at(time: number): ChapterView | null;
  readonly all: readonly ChapterView[];
}
/** The tile's width in the hover card; sprite tiles are scaled to it. */
const THUMB_WIDTH = 160;

export interface TransportDeps {
  readonly video: HTMLVideoElement;
  /** The card around the video; the viewport width lands on it as a CSS variable. */
  readonly card: HTMLElement;
  engine(): Mattebox | null;
}

export interface TransportBar {
  /** Refreshes the bar from the element and the engine. Called on a timer and on element events. */
  poll(): void;
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** mm:ss, or h:mm:ss past an hour. */
function fmtPresentation(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** Local wall clock, HH:MM:SS. */
function fmtClock(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function createTransportBar(host: HTMLElement, deps: TransportDeps): TransportBar {
  const { video } = deps;
  host.innerHTML = `
    <div class="tp-row tp-main">
      <button id="tpPlay" class="tp-play" type="button" title="Play or pause. Calls the video element's own play() and pause(); the engine follows the element.">▶</button>
      <span id="tpStart" class="tp-time tp-start"></span>
      <div class="tp-scrub">
        <input id="tpScrub" type="range" min="0" max="${STEPS}" value="0" step="1" aria-label="Seek" title="Seek bar across the seekable range. The darker band is media buffered ahead of the playhead; hover to read the time under the cursor.">
        <div id="tpBuffered" class="tp-buffered" aria-hidden="true"></div>
        <div id="tpHover" class="tp-hover" hidden>
          <canvas id="tpFrame" class="tp-frame" hidden></canvas>
          <img id="tpChapterImage" class="tp-chapter-image" alt="" hidden>
          <div id="tpThumb" class="tp-thumb" hidden><div id="tpThumbTile" class="tp-thumb-tile"></div></div>
          <span id="tpChapter" class="tp-chapter" hidden></span>
          <span id="tpHoverTime" class="tp-hover-time"></span>
        </div>
      </div>
      <span id="tpEnd" class="tp-time tp-end"></span>
      <span id="tpNow" class="tp-now"></span>
      <select id="tpScan" class="tp-select tp-scan" hidden aria-label="Fast forward and rewind" title="Fast forward and rewind through the I-frame track (engine.trick.setRate). The speed menu sets playback speed.">
        ${SCAN_RATES.map((r) => `<option value="${r}"${r === 1 ? ' selected' : ''}>${r < 0 ? `◀◀ ${-r}×` : r === 1 ? '1×' : `▶▶ ${r}×`}</option>`).join('')}
      </select>
      <button id="tpLive" class="small go-live" type="button" hidden title="Jump to the live edge (engine.live.seekToEdge). Appears once the playhead has fallen behind it.">Go live</button>
      <button id="tpMute" class="tp-mute" type="button" title="Mute or unmute the video element"></button>
      <input id="tpVolume" type="range" min="0" max="100" value="100" step="1" class="tp-volume" aria-label="Volume" title="Volume of the video element">
    </div>
    <div class="tp-row tp-meta">
      <span class="tp-stat" title="The box the video is drawn in, in CSS pixels. Set by the viewport menu on the right, capped by the width of the column.">
        <span class="tp-k">viewport</span> <span id="tpRendered" class="tp-v"></span>
      </span>
      <span class="tp-stat" title="The frame the engine is decoding right now (the element's videoWidth × videoHeight). It follows the rendition the engine picked, so it moves as the adaptive logic switches.">
        <span class="tp-k">frame</span> <span id="tpFrame" class="tp-v">—</span>
      </span>
      <span id="tpScale" class="tp-stat tp-scale" title="How the frame relates to the viewport: a frame larger than the box is downscaled, a smaller one upscaled."></span>
      <span class="tp-stat tp-chapters" id="tpChapters" hidden>
        <span class="tp-k">chapter</span>
        <details id="tpChapterMenu" class="tp-chapter-menu">
          <summary class="tp-chapter-select" title="Chapters (engine.chapters): the one under the playhead. Open to jump to another."><span id="tpChapterNow">—</span></summary>
          <ol id="tpChapterList" class="tp-chapter-list"></ol>
        </details>
      </span>
      <span class="tp-tracks" id="tpTracks" hidden>
        <label class="tp-stat" id="tpAudioWrap" hidden title="Audio track (engine.tracks.audio). One entry per language; the engine keeps it within the audio group the video rendition requires.">
          <span class="tp-k">audio</span>
          <select id="tpAudio" class="tp-select" aria-label="Audio track"></select>
        </label>
        <label class="tp-stat" id="tpTextWrap" hidden title="Subtitle track (engine.tracks.text). The same list the browser's caption menu shows; either place drives the other.">
          <span class="tp-k">subtitles</span>
          <select id="tpText" class="tp-select" aria-label="Subtitle track"></select>
        </label>
      </span>
      <label class="tp-stat" title="Playback rate (the element's playbackRate). The engine fetches by buffer time, so a faster rate just drains it sooner.">
        <span class="tp-k">speed</span>
        <select id="tpRate" class="tp-select" aria-label="Playback rate">
          ${RATES.map((r) => `<option value="${r}"${r === 1 ? ' selected' : ''}>${r}×</option>`).join('')}
        </select>
      </label>
      <span class="tp-display">
        <label class="tp-native" title="Swap this bar for the browser's own control bar. Useful to compare what the element does on its own."><input id="tpNativeToggle" type="checkbox"> native controls</label>
        <select id="tpViewport" class="tp-viewport tp-select" title="How large the player is drawn on the page. The number is the width; the card stays 16:9 and other aspect ratios letterbox inside it. Fit width fills the column.">
          ${VIEWPORTS.map((v) => `<option value="${v.value}">${v.label}</option>`).join('')}
        </select>
      </span>
    </div>
  `;
  const play = host.querySelector('#tpPlay') as HTMLButtonElement;
  const start = host.querySelector('#tpStart') as HTMLElement;
  const end = host.querySelector('#tpEnd') as HTMLElement;
  const now = host.querySelector('#tpNow') as HTMLElement;
  const scrub = host.querySelector('#tpScrub') as HTMLInputElement;
  const buffered = host.querySelector('#tpBuffered') as HTMLElement;
  const hover = host.querySelector('#tpHover') as HTMLElement;
  const hoverTime = host.querySelector('#tpHoverTime') as HTMLElement;
  const chapterTitle = host.querySelector('#tpChapter') as HTMLElement;
  const chapterImage = host.querySelector('#tpChapterImage') as HTMLImageElement;
  const frameCanvas = host.querySelector('#tpFrame') as HTMLCanvasElement;
  /** Hover positions asked for, and the newest one whose frame is on screen. */
  let hoverRequest = 0;
  let shownRequest = 0;
  const thumb = host.querySelector('#tpThumb') as HTMLElement;
  const thumbTile = host.querySelector('#tpThumbTile') as HTMLElement;
  const goLive = host.querySelector('#tpLive') as HTMLButtonElement;
  const scan = host.querySelector('#tpScan') as HTMLSelectElement;
  function trickApi(): TrickView | null {
    return (deps.engine() as { trick?: TrickView } | null)?.trick ?? null;
  }
  scan.addEventListener('change', () => trickApi()?.setRate(Number(scan.value)));
  const mute = host.querySelector('#tpMute') as HTMLButtonElement;
  const volume = host.querySelector('#tpVolume') as HTMLInputElement;
  const nativeToggle = host.querySelector('#tpNativeToggle') as HTMLInputElement;
  const viewport = host.querySelector('#tpViewport') as HTMLSelectElement;
  const main = host.querySelector('.tp-main') as HTMLElement;
  const rendered = host.querySelector('#tpRendered') as HTMLElement;
  const frame = host.querySelector('#tpFrame') as HTMLElement;
  const scale = host.querySelector('#tpScale') as HTMLElement;
  const tracksWrap = host.querySelector('#tpTracks') as HTMLElement;
  const chaptersWrap = host.querySelector('#tpChapters') as HTMLElement;
  const chapterMenu = host.querySelector('#tpChapterMenu') as HTMLDetailsElement;
  // A menu closes on a click anywhere else, or on Escape, as a select does.
  document.addEventListener('pointerdown', (event) => {
    if (chapterMenu.open && !chapterMenu.contains(event.target as Node)) chapterMenu.open = false;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && chapterMenu.open) {
      chapterMenu.open = false;
      (chapterMenu.querySelector('summary') as HTMLElement).focus();
    }
  });
  const chapterNow = host.querySelector('#tpChapterNow') as HTMLElement;
  const chapterList = host.querySelector('#tpChapterList') as HTMLElement;
  const audioWrap = host.querySelector('#tpAudioWrap') as HTMLElement;
  const audioSelect = host.querySelector('#tpAudio') as HTMLSelectElement;
  const textWrap = host.querySelector('#tpTextWrap') as HTMLElement;
  const textSelect = host.querySelector('#tpText') as HTMLSelectElement;
  const rate = host.querySelector('#tpRate') as HTMLSelectElement;

  let dragging = false;

  function liveApi(): LiveView | null {
    const engine = deps.engine();
    return (engine as { live?: LiveView } | null)?.live ?? null;
  }
  function pdtApi(): PdtView | null {
    const engine = deps.engine();
    return (engine as { pdt?: PdtView } | null)?.pdt ?? null;
  }
  function thumbnailsApi(): ThumbnailsView | null {
    const engine = deps.engine();
    return (engine as { thumbnails?: ThumbnailsView } | null)?.thumbnails ?? null;
  }

  function chaptersApi(): ChaptersView | null {
    return (deps.engine() as { chapters?: ChaptersView } | null)?.chapters ?? null;
  }

  /**
   * Fills the hover card for a time. The engine answers each source
   * separately and the card picks: a key frame decoded from the I-frame track
   * (engine.trick.frameAt), else the sprite tile, else the chapter's image,
   * with the chapter title under it. The tile or image shows at once; a
   * decoded frame replaces it when it arrives for the same position.
   */
  function showThumb(time: number): void {
    hoverRequest += 1;
    const request = hoverRequest;
    const trick = trickApi();
    if (trick?.available) {
      // The last decoded frame stays until a newer one arrives: the engine
      // decodes one at a time, so they arrive in order and never flicker.
      void trick.frameAt(time, { width: THUMB_WIDTH * 2 }).then((bitmap) => {
        if (bitmap === null || request < shownRequest) return;
        shownRequest = request;
        frameCanvas.width = bitmap.width;
        frameCanvas.height = bitmap.height;
        frameCanvas.getContext('2d')?.drawImage(bitmap, 0, 0);
        frameCanvas.hidden = false;
        thumb.hidden = true;
        chapterImage.hidden = true;
      });
    }
    const chapter = chaptersApi()?.at(time) ?? null;
    chapterTitle.hidden = chapter === null || chapter.title === '';
    chapterTitle.textContent = chapter?.title ?? '';
    // A decoded frame on screen stays; the tile and image fill in before the first one.
    if (!frameCanvas.hidden) return;
    const thumbnails = thumbnailsApi();
    const image = thumbnails?.at(time) == null ? chapter?.image?.url : undefined;
    chapterImage.hidden = image === undefined;
    if (image !== undefined) {
      if (chapterImage.src !== image) chapterImage.src = image;
      thumb.hidden = true;
      return;
    }
    paintThumb(thumb, thumbTile, thumbnails, time, THUMB_WIDTH);
  }

  /** The seekable span from the element, or the duration for a source that reports none. */
  function span(): { start: number; end: number } | null {
    const ranges = video.seekable;
    if (ranges.length > 0) {
      return { start: ranges.start(0), end: ranges.end(ranges.length - 1) };
    }
    if (Number.isFinite(video.duration) && video.duration > 0) {
      return { start: 0, end: video.duration };
    }
    return null;
  }

  /**
   * A time label: wall clock when the stream carries a date anchor, otherwise
   * elapsed presentation time. The title names the label's role and gives the
   * raw presentation time either way.
   */
  function label(role: string, time: number): { text: string; title: string } {
    const clock = pdtApi()?.toWallClock(time) ?? null;
    if (clock !== null) {
      return {
        text: fmtClock(clock),
        title: `${role}, as wall clock from the stream's date anchor · ${time.toFixed(1)}s presentation time`,
      };
    }
    return {
      text: fmtPresentation(time),
      title: `${role}, as presentation time (the stream carries no date anchor) · ${time.toFixed(1)}s`,
    };
  }

  function timeAt(fraction: number): number | null {
    const s = span();
    if (s === null) return null;
    return s.start + Math.min(1, Math.max(0, fraction)) * (s.end - s.start);
  }

  function seekToFraction(fraction: number): void {
    const t = timeAt(fraction);
    if (t !== null) video.currentTime = t;
  }

  play.addEventListener('click', () => {
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  });
  // With an I-frame track the bar is a scrub bar, as Video.js's smooth
  // seeking: the first move while pressed starts scrubbing, every move shows
  // the key frame there (engine.trick.scrubTo), and release lands and resumes.
  // A click without a move is a plain seek. Without an I-frame track, dragging
  // shows the time and releasing seeks.
  let pressed = false;
  let scrubbing = false;
  scrub.addEventListener('pointerdown', () => {
    dragging = true;
    pressed = true;
  });
  scrub.addEventListener('input', () => {
    const t = timeAt(Number(scrub.value) / STEPS);
    if (t === null) return;
    now.textContent = label('Playhead', t).text;
    const trick = trickApi();
    if (pressed && !scrubbing && trick?.available) {
      trick.scrubStart();
      scrubbing = true;
    }
    if (scrubbing) trick?.scrubTo(t);
  });
  scrub.addEventListener('change', () => {
    dragging = false;
    pressed = false;
    const t = timeAt(Number(scrub.value) / STEPS);
    if (scrubbing) {
      scrubbing = false;
      trickApi()?.scrubEnd(t ?? undefined);
      return;
    }
    seekToFraction(Number(scrub.value) / STEPS);
  });
  // A drag the browser takes over (a scroll, a lost pointer) ends where it was.
  scrub.addEventListener('pointercancel', () => {
    pressed = false;
    if (!scrubbing) return;
    scrubbing = false;
    dragging = false;
    trickApi()?.scrubEnd();
  });
  scrub.addEventListener('pointermove', (event) => {
    const rect = scrub.getBoundingClientRect();
    const fraction = (event.clientX - rect.left) / rect.width;
    const t = timeAt(fraction);
    if (t === null) {
      hover.hidden = true;
      return;
    }
    const l = label('Time under the cursor', t);
    hoverTime.textContent = l.text;
    hover.title = l.title;
    showThumb(t);
    hover.style.left = `${(fraction * 100).toFixed(2)}%`;
    hover.hidden = false;
  });
  scrub.addEventListener('pointerleave', () => {
    hover.hidden = true;
    // The next hover starts from the tile, not a frame from this one.
    frameCanvas.hidden = true;
  });
  goLive.addEventListener('click', () => liveApi()?.seekToEdge());
  // The menu follows the engine: scanning ends on its own at the edge or the start.
  mute.addEventListener('click', () => {
    video.muted = !video.muted;
    poll();
  });
  volume.addEventListener('input', () => {
    video.volume = Number(volume.value) / 100;
    if (video.volume > 0) video.muted = false;
    poll();
  });

  function applyNative(native: boolean): void {
    video.controls = native;
    host.classList.toggle('tp-native-on', native);
    nativeToggle.checked = native;
  }
  nativeToggle.addEventListener('change', () => {
    applyNative(nativeToggle.checked);
    try {
      localStorage.setItem(CONTROLS_KEY, nativeToggle.checked ? '1' : '0');
    } catch {
      // Storage is a convenience; the toggle still works for the session.
    }
  });
  let remembered = false;
  try {
    remembered = localStorage.getItem(CONTROLS_KEY) === '1';
  } catch {
    // No storage: custom controls, the playground's default.
  }
  applyNative(remembered);

  rate.addEventListener('change', () => {
    video.playbackRate = Number(rate.value);
  });

  audioSelect.addEventListener('change', () => {
    deps.engine()?.tracks.audio.select(audioSelect.value);
  });
  textSelect.addEventListener('change', () => {
    const engine = deps.engine();
    if (engine === null) return;
    if (textSelect.value === '') engine.tracks.text.off();
    else engine.tracks.text.select(textSelect.value);
  });

  // The chapter menu: every chapter with its image, title, and start time.
  // Rebuilt only when the list changes, so an open menu stays put; the
  // current entry is marked on every poll.
  let chaptersSignature = '';
  function renderChapters(): void {
    const all = chaptersApi()?.all ?? [];
    const signature = all.map((c) => `${c.id}@${c.start}`).join('|');
    if (signature !== chaptersSignature) {
      chaptersSignature = signature;
      setChildren(
        chapterList,
        ...all.map((chapter) => {
          const item = document.createElement('li');
          const button = document.createElement('button');
          button.type = 'button';
          button.dataset.start = String(chapter.start);
          if (chapter.image !== undefined) {
            const img = document.createElement('img');
            img.src = chapter.image.url;
            img.alt = '';
            button.append(img);
          }
          const title = document.createElement('span');
          title.className = 'tp-chapter-title';
          title.textContent = chapter.title === '' ? 'Untitled' : chapter.title;
          const time = document.createElement('span');
          time.className = 'tp-chapter-time';
          time.textContent = fmtPresentation(chapter.start);
          button.append(title, time);
          button.addEventListener('click', () => {
            video.currentTime = chapter.start;
            chapterMenu.open = false;
          });
          item.append(button);
          return item;
        }),
      );
      chaptersWrap.hidden = all.length === 0;
    }
    const current = chaptersApi()?.at(video.currentTime) ?? null;
    chapterNow.textContent = current === null ? '—' : current.title || 'Untitled';
    for (const button of chapterList.querySelectorAll<HTMLElement>('button')) {
      const on = current !== null && Number(button.dataset.start) === current.start;
      button.toggleAttribute('aria-current', on);
    }
  }

  // The selects rebuild only when their inputs change, so an open menu is
  // never torn down under the pointer by the half-second poll.
  let tracksSignature = '';
  function renderTracks(): void {
    const engine = deps.engine();
    const available = engine?.tracks.all ?? [];
    const activeAudio = engine?.tracks.audio.active?.id;
    const activeText = engine?.tracks.text.active?.id;
    const audio = collapseGroups(
      available.filter((t) => t.contentType === 'audio'),
      activeAudio,
    );
    const text = collapseGroups(
      available.filter((t) => t.contentType === 'text'),
      activeText,
    );
    const signature = JSON.stringify([
      audio.map((t) => t.id),
      text.map((t) => t.id),
      activeAudio,
      activeText,
    ]);
    if (signature === tracksSignature) return;
    tracksSignature = signature;

    // A track nothing here can play stays listed, disabled, for diagnosis.
    const playables = [
      ...(engine?.tracks.audio.available ?? []),
      ...(engine?.tracks.text.available ?? []),
    ];
    const option = (t: Track, active: string | undefined): HTMLOptionElement => {
      const playable = playables.includes(t);
      const node = new Option(
        playable ? trackName(t) : `${trackName(t)} (not playable)`,
        t.id,
        false,
        t.id === active,
      );
      node.disabled = !playable;
      return node;
    };
    setChildren(audioSelect, ...audio.map((t) => option(t, activeAudio)));
    setChildren(
      textSelect,
      new Option('Off', '', false, activeText === undefined),
      ...text.map((t) => option(t, activeText)),
    );
    // One audio track is a fact, not a choice.
    audioWrap.hidden = audio.length < 2;
    textWrap.hidden = text.length === 0;
    tracksWrap.hidden = audioWrap.hidden && textWrap.hidden;
  }

  function applyViewport(value: string): void {
    deps.card.style.setProperty('--viewport-width', value === 'fit' ? '100%' : `${value}px`);
    viewport.value = value;
  }
  viewport.addEventListener('change', () => {
    applyViewport(viewport.value);
    try {
      localStorage.setItem(VIEWPORT_KEY, viewport.value);
    } catch {
      // Storage is a convenience.
    }
  });
  // 360p by default: a full-width player on a wide page is a wall, and the
  // point of the viewport is to see the frame at a size a viewer would.
  let rememberedViewport = '640';
  try {
    const saved = localStorage.getItem(VIEWPORT_KEY);
    if (saved !== null && VIEWPORTS.some((v) => v.value === saved)) rememberedViewport = saved;
  } catch {
    // No storage: 640 × 360.
  }
  applyViewport(rememberedViewport);

  function poll(): void {
    // The status row: the box the video lands in, the frame decoded into
    // it, and how the two relate. Labelled so each number explains itself.
    const rect = video.getBoundingClientRect();
    rendered.textContent = `${Math.round(rect.width)}×${Math.round(rect.height)}`;
    if (video.videoWidth > 0 && rect.width > 0) {
      frame.textContent = `${video.videoWidth}×${video.videoHeight}`;
      const ratio = video.videoWidth / rect.width;
      scale.textContent =
        ratio > 1.05
          ? `${ratio.toFixed(1)}× downscaled`
          : ratio < 0.95
            ? `${(1 / ratio).toFixed(1)}× upscaled`
            : '1:1';
      scale.hidden = false;
    } else {
      frame.textContent = '—';
      scale.hidden = true;
    }
    // With native controls the browser draws the transport; the whole top
    // row goes, and the track menus with it (the caption menu is native).
    main.hidden = host.classList.contains('tp-native-on');
    if (document.activeElement !== rate) {
      const current = String(video.playbackRate);
      if (rate.value !== current && RATES.includes(video.playbackRate)) rate.value = current;
    }
    renderTracks();
    renderChapters();
    play.textContent = video.paused ? '▶' : '❚❚';
    play.title = video.paused
      ? "Play: calls the video element's own play(); the engine follows the element"
      : "Pause: calls the video element's own pause(); the engine follows the element";
    mute.textContent = video.muted || video.volume === 0 ? '🔇' : '🔊';
    if (document.activeElement !== volume) {
      volume.value = String(Math.round((video.muted ? 0 : video.volume) * 100));
    }

    const s = span();
    if (s === null || s.end <= s.start) {
      start.textContent = '';
      end.textContent = '';
      now.textContent = '';
      scrub.disabled = true;
      buffered.style.width = '0';
      goLive.hidden = true;
      return;
    }
    scrub.disabled = false;
    const live = liveApi();
    const length = s.end - s.start;
    const startLabel = label(
      'Start of the seekable range: the oldest point you can seek to',
      s.start,
    );
    const endLabel = label(
      live?.edge != null
        ? 'End of the seekable range: the live edge, which keeps moving'
        : 'End of the seekable range',
      s.end,
    );
    start.textContent = startLabel.text;
    start.title = startLabel.title;
    end.textContent = endLabel.text;
    end.title = endLabel.title;
    if (!dragging) {
      scrub.value = String(Math.round(((video.currentTime - s.start) / length) * STEPS));
      const nowLabel = label('Playhead: the time now playing', video.currentTime);
      now.textContent = nowLabel.text;
      now.title = nowLabel.title;
    }
    // Buffered ahead of the playhead, drawn as a band on the track.
    let ahead = video.currentTime;
    for (let i = 0; i < video.buffered.length; i += 1) {
      if (video.buffered.start(i) <= video.currentTime + 0.25 && video.buffered.end(i) > ahead) {
        ahead = video.buffered.end(i);
      }
    }
    const from = Math.max(0, (video.currentTime - s.start) / length);
    const to = Math.min(1, (ahead - s.start) / length);
    buffered.style.left = `${(from * 100).toFixed(2)}%`;
    buffered.style.width = `${(Math.max(0, to - from) * 100).toFixed(2)}%`;

    // Latency itself reads in the status row below; here only the way back.
    goLive.hidden = live === null || live.edge === null || live.atEdge;
    // Scanning needs an I-frame track; without one the speed dial is the only control.
    const trick = trickApi();
    scan.hidden = trick === null || !trick.available;
    if (trick?.available) {
      if (document.activeElement !== scan && scan.value !== String(trick.rate)) {
        scan.value = String(trick.rate);
      }
    }
  }

  for (const type of ['play', 'pause', 'timeupdate', 'volumechange', 'durationchange', 'seeked']) {
    video.addEventListener(type, poll);
  }
  poll();
  return { poll };
}
