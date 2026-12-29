/**
 * Track enumeration and selection, the engine.tracks surface. `all` lists
 * every track. The list of a content type leaves out a track no sink
 * renders or the browser cannot decode: that is how a deployment without
 * text-webvtt degrades gracefully instead of crashing, and how a menu
 * leaves out an AC-3 track in a browser without AC-3.
 */

import type { CueTracks, TracksApi, TypedTracks } from '../types/facade.js';
import type { ContentType, Track } from '../types/ir.js';
import type { KernelState } from '../types/kernel.js';
import type { Command } from '../types/messages.js';
import { cueFormat } from './mime.js';
import { isTrick } from './presentation.js';
import { isUndecodable } from './reducer.js';

export interface TrackRegistryDeps {
  getState(): KernelState;
  dispatch(cmd: Command): void;
  emitEvent(event: string, payload: unknown): void;
  /** Whether a sink is registered for the content type, from the bus registry. */
  hasSink(contentType: ContentType): boolean;
  /** Whether a stage declares it plays the cue format (`cueFormat`), from the composition's capabilities. */
  plays(contentType: ContentType, format: string): boolean;
}

/**
 * Cue tracks need a stage for their format, not only a sink: one text sink
 * serves every subtitle format, and a WebVTT stage cannot read TTML. In fMP4
 * the codec family tells the formats apart (stpp, wvtt). Media formats are
 * the browser's to decode, which the codec filter answers.
 */
function formatPlays(deps: TrackRegistryDeps, track: Track): boolean {
  if (track.contentType !== 'text' && track.contentType !== 'metadata') return true;
  return deps.plays(track.contentType, cueFormat(track.mimeType, track.renditions[0]?.codecs));
}

function allTracks(state: KernelState): readonly Track[] {
  if (state.presentation === null) return [];
  return state.presentation.periods.flatMap((period) => period.tracks);
}

export function createTrackRegistry(deps: TrackRegistryDeps): TracksApi {
  /** Why the page cannot select a track, or null when it can. */
  function refusal(track: Track): string | null {
    // An I-frame-only track cannot play at normal speed; the trick-play
    // stage selects it itself, for fast forward and rewind.
    if (isTrick(track)) return `trick track: ${track.id}`;
    // The reducer cannot see the sink registry, so the check lives here.
    if (!deps.hasSink(track.contentType)) return `no sink registered for '${track.contentType}'`;
    if (!formatPlays(deps, track)) return `no stage plays '${track.mimeType}'`;
    return null;
  }

  function typed(contentType: ContentType): TypedTracks {
    const declared = () =>
      allTracks(deps.getState()).filter((track) => track.contentType === contentType);
    return {
      get available() {
        return declared().filter(
          (track) => refusal(track) === null && !isUndecodable(deps.getState(), track),
        );
      },
      get active() {
        const activeId = deps.getState().tracks.active.get(contentType);
        return declared().find((track) => track.id === activeId) ?? null;
      },
      select(trackId) {
        const track = declared().find((each) => each.id === trackId);
        // The id of a subtitle must never change the audio.
        const reason =
          track === undefined ? `unknown ${contentType} track: ${trackId}` : refusal(track);
        if (reason !== null) {
          deps.emitEvent('command:rejected', { command: 'SELECT_TRACK', reason });
          return;
        }
        deps.dispatch({ type: 'SELECT_TRACK', trackId });
      },
    };
  }

  function cues(contentType: 'text' | 'metadata'): CueTracks {
    return Object.assign(typed(contentType), {
      off: () => deps.dispatch({ type: 'DESELECT_TRACK', contentType }),
    });
  }

  return {
    video: typed('video'),
    audio: typed('audio'),
    text: cues('text'),
    metadata: cues('metadata'),
    get all() {
      return allTracks(deps.getState());
    },
  };
}
