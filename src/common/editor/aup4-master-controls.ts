/* SPDX-License-Identifier: AGPL-3.0-only */

import { readClipLoop } from './audio-clip-loop.ts';
import { AUP4_EDITOR_TRACK_GAIN_LIMIT } from './aup4-profile-values.js';
import { defaultMixerChannelMapV21, normalizeMixerGraphV21 } from './mixer-graph-v21.ts';
import { isMixerGraphV21Surface } from './mixer-graph-surface-v21.ts';
import { readMidiClip, readMidiTrack } from './midi-model.ts';
import { hasProductionMixerProjectAuthority } from './project-schema-version.ts';

interface RackOwner {
	readonly effectsActive?: boolean;
	readonly effects?: readonly Readonly<{ enabled?: boolean; bypassed?: boolean }>[];
	readonly opaqueExtensions?: Readonly<{ effects?: unknown; aup4WaveTracks?: unknown; aup4WaveClips?: unknown; aup4WaveClip?: unknown }>;
}

interface NativeTrack extends RackOwner {
	readonly id: string;
	readonly type: string;
	readonly clipIds?: readonly string[];
	readonly gain?: number;
	readonly pan?: number;
	readonly mute?: boolean;
	readonly solo?: boolean;
	readonly envelope?: readonly unknown[];
}

interface NativeClip extends RackOwner {
	readonly id: string;
	readonly sourceId: string;
	readonly timelineStartFrame?: number;
	readonly durationFrames?: number;
	readonly sourceStartFrame: number;
	readonly sourceDurationFrames: number;
	readonly trimStartFrames: number;
	readonly trimEndFrames: number;
	readonly gain: number;
	readonly fadeInFrames: number;
	readonly fadeOutFrames: number;
	readonly envelope: readonly unknown[];
	readonly reversed: boolean;
	readonly inverted: boolean;
	readonly pitchCents: number;
	readonly speedRatio: number;
	readonly stretchToTempo: boolean;
	readonly warpMap: unknown;
}

interface NativeSource {
	readonly id: string;
	readonly kind?: string;
	readonly channelCount?: number;
	readonly sampleRate: number;
	readonly frameCount?: number;
}

interface MasterControlProject {
	readonly masterChannels: number;
	readonly master?: RackOwner & Readonly<{ gain?: number; mute?: boolean; pan?: number; solo?: boolean; envelope?: readonly unknown[] }>;
	readonly mixer?: unknown;
	readonly automationLanes?: readonly unknown[];
	readonly metadata?: Readonly<{ adm?: unknown }>;
	readonly tracks: readonly NativeTrack[];
	readonly clips: readonly NativeClip[];
	readonly sources: readonly NativeSource[];
	readonly sampleRate: number;
}

export interface AudacityMasterControlProjection {
	readonly gain?: number;
	readonly mute?: true;
}

interface DirectTrack {
	readonly width: number;
	readonly hasAudio: boolean;
	readonly overlaps: boolean;
	readonly hasClipFades: boolean;
}

/** Use native track faders only when the complete programme is linear and directly routed. */
export function planAudacityMasterControlProjection(project: MasterControlProject): AudacityMasterControlProjection {
	const { master, mixer } = project;
	const gain = master?.gain ?? 1, mute = master?.mute === true;
	if ((gain === 1 && !mute) || project.masterChannels !== 2 || master?.pan || master?.solo
		|| master?.envelope?.length || project.automationLanes?.length || project.metadata?.adm != null
		|| hasUnverifiedProcessing(master) || !hasProductionMixerProjectAuthority(project) || !isMixerGraphV21Surface(mixer)) return {};
	if (project.tracks.some(track => track.type !== 'audio' && track.type !== 'label')) return {};
	const audioTracks = project.tracks.filter(track => track.type === 'audio');
	const clips = new Map(project.clips.map(clip => [clip.id, clip]));
	const sources = new Map(project.sources.map(source => [source.id, source]));
	const tracks = new Map<string, DirectTrack>();
	for (const track of audioTracks) {
		// Audacity's solo overrides track mute. Editable MIDI can play its live instrument instead of the stored PCM.
		if (track.solo || track.pan || track.envelope?.length || hasUnverifiedProcessing(track) || readMidiTrack(track)) return {};
		const media = directTrackGeometry(track, clips, sources, project.sampleRate);
		if (!media) return {};
		tracks.set(track.id, media);
	}
	const emittingTracks = audioTracks.filter(track => tracks.get(track.id)?.hasAudio);
	if (!emittingTracks.length || !hasDirectProgrammeRoutes(mixer, tracks)) return {};
	const gainsFit = gain !== 1 && audacityTrackGainFits(gain) && emittingTracks.every(track => {
		const media = tracks.get(track.id)!;
		const trackGain = track.gain ?? 1;
		// Audacity's centered mono uses unity per side, unlike the editor's stereo panner.
		return media.width === 2 && !media.overlaps && !media.hasClipFades
			&& audacityTrackGainFits(trackGain) && audacityTrackGainFits(trackGain * gain);
	});
	return { ...(gainsFit ? { gain } : {}), ...(mute ? { mute: true } : {}) };
}

function audacityTrackGainFits(gain: number): boolean {
	return Number.isFinite(gain) && gain >= 0 && gain <= AUP4_EDITOR_TRACK_GAIN_LIMIT;
}

function directTrackGeometry(track: NativeTrack, clips: ReadonlyMap<string, NativeClip>, sources: ReadonlyMap<string, NativeSource>,
	sampleRate: number): DirectTrack | null {
	let width = 0;
	let hasClipFades = false;
	const spans: Array<Readonly<{ start: number; end: number }>> = [];
	for (const id of track.clipIds ?? []) {
		const clip = clips.get(id), source = clip && sources.get(clip.sourceId);
		if (!clip || !source || source.kind !== 'audio' || source.sampleRate !== sampleRate
			|| (source.channelCount !== 1 && source.channelCount !== 2) || (width && width !== source.channelCount)
			|| !isDirectClipMaterial(clip, source)) return null;
		width = source.channelCount;
		// Master mute silences this direct route after its clip fades.
		hasClipFades ||= Boolean(clip.fadeInFrames || clip.fadeOutFrames);
		spans.push({ start: clip.timelineStartFrame, end: clip.timelineStartFrame + clip.durationFrames });
	}
	spans.sort((left, right) => left.start - right.start);
	return { width: width || 2, hasAudio: spans.length > 0, hasClipFades,
		overlaps: spans.some((span, index) => index > 0 && span.start < spans[index - 1]!.end) };
}

function isDirectClipMaterial(clip: NativeClip, source: NativeSource): clip is NativeClip & Readonly<{ timelineStartFrame: number; durationFrames: number }> {
	return !hasUnverifiedProcessing(clip) && !readMidiClip(clip) && !clip.reversed && !clip.inverted && !clip.pitchCents && clip.speedRatio === 1
		&& !clip.stretchToTempo && clip.warpMap == null && !readClipLoop(clip)
		&& clip.gain === 1 && !clip.envelope.length
		&& Number.isSafeInteger(clip.timelineStartFrame) && clip.durationFrames === clip.sourceDurationFrames
		&& clip.trimStartFrames === clip.sourceStartFrame
		&& clip.sourceStartFrame + clip.sourceDurationFrames + clip.trimEndFrames === source.frameCount;
}

function hasDirectProgrammeRoutes(mixer: unknown, tracks: ReadonlyMap<string, DirectTrack>): boolean {
	let graph;
	try { graph = normalizeMixerGraphV21(mixer); } catch { return false; }
	if (graph.groups.length || graph.sends.length || graph.cues.length || graph.vcas.length || graph.outputs.length !== 1
		|| graph.edges.length !== tracks.size + 1) return false;
	const [output] = graph.outputs;
	if (output?.role !== 'main' || output.channelCount !== 2) return false;
	const seen = new Set<string>();
	for (const edge of graph.edges) {
		if (edge.kind !== 'assignment' || edge.position !== 'post-fader' || edge.level !== 1 || !edge.enabled) return false;
		const key = edge.source.kind === 'master' ? 'master' : edge.source.kind === 'track' ? `track:${edge.source.id}` : null;
		if (key === null || seen.has(key)) return false;
		seen.add(key);
		const width = edge.source.kind === 'master' ? 2 : edge.source.kind === 'track' ? tracks.get(edge.source.id)?.width : undefined;
		if (!width || (edge.source.kind === 'master'
			? edge.destination.kind !== 'output' || edge.destination.id !== output.id : edge.destination.kind !== 'master')) return false;
		const map = defaultMixerChannelMapV21(width, 2);
		if (edge.channelMap.length !== map.length || edge.channelMap.some((channel, index) => channel !== map[index])) return false;
	}
	return seen.has('master');
}

function hasUnverifiedProcessing(owner: RackOwner | undefined): boolean {
	const opaque = owner?.opaqueExtensions;
	return opaque?.effects != null || opaque?.aup4WaveTracks != null || opaque?.aup4WaveClips != null || opaque?.aup4WaveClip != null
		|| Boolean(owner?.effectsActive !== false
		&& owner?.effects?.some(effect => effect.enabled !== false && effect.bypassed !== true));
}
