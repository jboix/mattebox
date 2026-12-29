/**
 * Alternate audio: a second media pipeline on sb:audio. The kernel already
 * schedules audio tracks generically, so this stage owns selection and
 * sync, not scheduling. Its core job is entanglement #2's other half:
 * switching the video rendition can change the required audio group, and
 * the audio track must follow, as one arbitration outcome.
 *
 * The coupling table carries the group each video rendition requires. This
 * slice watches the active video rendition; when its coupling names an
 * audio group the current audio track is not in, it selects a track in
 * that group — preferring the current language so a group switch does not
 * silently change languages. A track offered in several groups needs no
 * switch when it is in the required one: the kernel plays its rendition
 * there.
 *
 * A user choice is remembered as its language and its characteristics, and
 * re-applied on top of every group switch, so `alt-audio` never fights
 * `engine.tracks.audio.select`: an audio description track chosen in one group
 * stays an audio description track in the next, not the regular track in
 * the same language.
 */

import { scheduled } from '../../kernel/effects.js';
import { groupOf } from '../../kernel/rendition-select.js';
import type { KernelState, SliceReducer } from '../../types/kernel.js';
import type { Effect } from '../../types/messages.js';
import type { Stage } from '../../types/stage.js';

interface AltAudioSlice {
  /** The language the user last chose, sticky across group switches. */
  readonly preferredLang: string | null;
  /** The characteristic tags of the track the user last chose. */
  readonly preferredCharacteristics: readonly string[];
}

const INITIAL: AltAudioSlice = { preferredLang: null, preferredCharacteristics: [] };

interface AudioTrackInfo {
  readonly id: string;
  /** Every audio group the track is offered in, one per rendition. */
  readonly groups: readonly string[];
  readonly lang: string | null;
  readonly characteristics: readonly string[];
  readonly isDefault: boolean;
}

/** Audio tracks with their groups parsed from the `group:name` rendition id convention. */
function audioTracks(kernel: Readonly<KernelState>): readonly AudioTrackInfo[] {
  const out: AudioTrackInfo[] = [];
  for (const period of kernel.presentation?.periods ?? []) {
    for (const track of period.tracks) {
      if (track.contentType !== 'audio') continue;
      out.push({
        id: track.id,
        groups: track.renditions.map((r) => groupOf(r.id)),
        lang: track.lang ?? null,
        characteristics: track.characteristics ?? [],
        isDefault: track.role === 'main',
      });
    }
  }
  return out;
}

/** The audio group the active video rendition's coupling requires, or null. */
function requiredGroup(kernel: Readonly<KernelState>): string | null {
  const activeVideo = kernel.quality.active;
  if (activeVideo === null) return null;
  const coupling = kernel.presentation?.couplings.find((c) => c.renditionId === activeVideo);
  return coupling?.requires.audio ?? null;
}

function sameTags(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((tag) => b.includes(tag));
}

/**
 * Picks the audio track in `group`: the preferred language with the
 * preferred characteristics, then the language alone, then default, then
 * first.
 */
function pickInGroup(
  tracks: readonly AudioTrackInfo[],
  group: string,
  preference: AltAudioSlice,
): AudioTrackInfo | null {
  const inGroup = tracks.filter((t) => t.groups.includes(group));
  if (inGroup.length === 0) return null;
  const { preferredLang, preferredCharacteristics } = preference;
  const sameLang = preferredLang !== null ? inGroup.filter((t) => t.lang === preferredLang) : [];
  return (
    sameLang.find((t) => sameTags(t.characteristics, preferredCharacteristics)) ??
    sameLang[0] ??
    inGroup.find((t) => t.isDefault) ??
    (inGroup[0] as AudioTrackInfo)
  );
}

/** Loops a command back into the bus through a zero-delay schedule effect. */
function select(trackId: string): Effect {
  // The group follows a video switch the viewer may not even notice: the
  // old group plays out to a boundary ahead, so audio never runs dry.
  return scheduled('alt-audio:select', { type: 'SELECT_TRACK', trackId, apply: 'soon' });
}

const reduceAltAudio: SliceReducer<AltAudioSlice> = (slice, msg, kernel) => {
  const state = slice ?? INITIAL;

  if (msg.type === 'LOAD' || msg.type === 'UNLOAD' || msg.type === 'DETACH') {
    return [INITIAL, []];
  }

  // Remember an explicit audio selection as a language and its characteristics.
  if (msg.type === 'SELECT_TRACK') {
    const chosen = audioTracks(kernel).find((t) => t.id === msg.trackId);
    if (chosen === undefined) return [state, []];
    return [
      {
        preferredLang: chosen.lang ?? state.preferredLang,
        preferredCharacteristics: chosen.characteristics,
      },
      [],
    ];
  }

  // A manifest or playlist landing, or a video rendition change, may require
  // a different audio group. Reconcile the active audio track to it.
  if (
    msg.type === 'MANIFEST_LOADED' ||
    msg.type === 'PLAYLIST_REFRESHED' ||
    msg.type === 'SEGMENT_LOADED'
  ) {
    const group = requiredGroup(kernel);
    if (group === null) return [state, []];
    const active = kernel.tracks.active.get('audio');
    const tracks = audioTracks(kernel);
    const activeInfo = tracks.find((t) => t.id === active);
    // A track offered in the group already: the kernel plays its rendition there.
    if (activeInfo?.groups.includes(group) === true) return [state, []];
    const target = pickInGroup(tracks, group, state);
    if (target === undefined || target === null || target.id === active) return [state, []];
    return [state, [select(target.id)]];
  }

  return [state, []];
};

/** The stage factory. */
export default function altAudio(): Stage {
  return {
    name: 'alt-audio',
    provides: ['alt-audio'],
    // Audio group switching crosses codec boundaries, so the
    // changeType machinery must be present; the loader pulls codec-switch in.
    requires: ['scheduler', 'codec-switch'],
    install(ctx) {
      ctx.reduce('alt-audio', reduceAltAudio as SliceReducer);
    },
  };
}
