/* SPDX-License-Identifier: AGPL-3.0-only */

import { readClipLoop } from './audio-clip-loop.ts';
import { AUDACITY_ENVELOPE_MINIMUM_VALUE } from './aup4-envelope-interpolation.ts';
import { AUP4_CLIP_ENVELOPE_MAX } from './aup4-export-envelopes.js';
import { AUP4_OWNED_FEATURE_CARRIAGE } from './aup4-feature-omissions.ts';
import { AUP4_EDITOR_TRACK_GAIN_LIMIT } from './aup4-profile-values.js';
import { normalizeAutomationLaneV21, type AutomationLaneV21 } from './automation-lane-v21.ts';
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

interface AudacityTrackGainAutomation {
	readonly faders: ReadonlyMap<string, number>;
	readonly lanes: readonly AutomationLaneV21[];
	readonly items: readonly Readonly<Record<string, unknown>>[];
}

/** Use native track faders only when the complete programme is linear and directly routed. */
export function planAudacityMasterControlProjection(project: MasterControlProject): AudacityMasterControlProjection {
	const { master } = project;
	const gain = master?.gain ?? 1, mute = master?.mute === true;
	if ((gain === 1 && !mute) || project.automationLanes?.length) return {};
	const programme = directAudacityProgramme(project);
	if (!programme) return {};
	const { emittingTracks, tracks } = programme;
	const gainsFit = gain !== 1 && audacityTrackGainFits(gain) && emittingTracks.every(track => {
		const media = tracks.get(track.id)!;
		const trackGain = track.gain ?? 1;
		// Audacity's centered mono uses unity per side, unlike the editor's stereo panner.
		return media.width === 2 && !media.overlaps && !media.hasClipFades
			&& audacityTrackGainFits(trackGain) && audacityTrackGainFits(trackGain * gain);
	});
	return { ...(gainsFit ? { gain } : {}), ...(mute ? { mute: true } : {}) };
}

/** Deliver an independent constant gain lane using the receiving track's editable native fader. */
export function planAudacityTrackGainAutomation(project: MasterControlProject): AudacityTrackGainAutomation | null {
	if (!project.automationLanes?.length || (project.master?.gain ?? 1) !== 1 || project.master?.mute) return null;
	const programme = directAudacityProgramme(project, true);
	if (!programme) return null;
	let lanes: AutomationLaneV21[];
	try { lanes = project.automationLanes.map(value => normalizeAutomationLaneV21(value)); } catch { return null; }
	const byTrack = new Map<string, AutomationLaneV21[]>();
	for (const lane of lanes) {
		const { address } = lane;
		if (address.kind !== 'strip' || address.strip.kind !== 'track') return null;
		const list = byTrack.get(address.strip.id);
		if (list) list.push(lane); else byTrack.set(address.strip.id, [lane]);
	}
	const faders = new Map<string, number>();
	const converted = new Set<string>();
	const items: Readonly<Record<string, unknown>>[] = [];
	for (const track of programme.emittingTracks) {
		const trackLanes = byTrack.get(track.id);
		const lane = trackLanes?.[0];
		const gain = lane?.points[0]?.value;
		const media = programme.tracks.get(track.id)!;
		if (trackLanes?.length !== 1 || lane?.address.kind !== 'strip' || lane.address.parameterId !== 'gain'
			|| gain === undefined || !audacityTrackGainFits(gain)
			|| media.width !== 2 || media.overlaps || media.hasClipFades) continue;
		// Playback holds the boundary values and Bézier controls store absolute gain.
		if (lane.points.some(point => point.value !== gain) || lane.segments.some(segment => segment.kind === 'bezier'
			&& (segment.control1.value !== gain || segment.control2.value !== gain))) continue;
		faders.set(track.id, gain);
		converted.add(lane.id);
		items.push({ code: 'TRACK_FADER_GAIN_CONVERTED', severity: 'info', disposition: 'converted',
			scope: { kind: 'track', trackId: track.id }, data: { laneId: lane.id, authoredGain: gain },
			message: 'Constant track gain automation was written to the native track fader.' });
	}
	if (!converted.size) return null;
	const remaining = lanes.filter(lane => !converted.has(lane.id));
	if (remaining.length) {
		items.push({ code: AUP4_OWNED_FEATURE_CARRIAGE.audioAutomation.code, severity: 'warning', disposition: 'omitted',
			scope: { kind: 'project' }, data: { laneIds: remaining.map(lane => lane.id) },
			message: 'Remaining automation curves could not be represented in the Audacity copy.' });
	}
	return { faders, lanes: remaining, items };
}

function directAudacityProgramme(project: MasterControlProject, allowNativeClipGain = false) {
	const { master, mixer } = project;
	if (project.masterChannels !== 2 || master?.pan || master?.solo || master?.envelope?.length || project.metadata?.adm != null
		|| hasUnverifiedProcessing(master) || !hasProductionMixerProjectAuthority(project) || !isMixerGraphV21Surface(mixer)) return null;
	if (project.tracks.some(track => track.type !== 'audio' && track.type !== 'label')) return null;
	const audioTracks = project.tracks.filter(track => track.type === 'audio');
	const clips = new Map(project.clips.map(clip => [clip.id, clip]));
	const sources = new Map(project.sources.map(source => [source.id, source]));
	const tracks = new Map<string, DirectTrack>();
	for (const track of audioTracks) {
		// Audacity's solo overrides track mute. Editable MIDI can play its live instrument instead of the stored PCM.
		if (track.solo || track.pan || track.envelope?.length || hasUnverifiedProcessing(track) || readMidiTrack(track)) return null;
		const media = directTrackGeometry(track, clips, sources, project.sampleRate, allowNativeClipGain);
		if (!media) return null;
		tracks.set(track.id, media);
	}
	const emittingTracks = audioTracks.filter(track => tracks.get(track.id)?.hasAudio);
	return emittingTracks.length && hasDirectProgrammeRoutes(mixer, tracks) ? { emittingTracks, tracks } : null;
}

function audacityTrackGainFits(gain: number): boolean {
	return Number.isFinite(gain) && gain >= 0 && gain <= AUP4_EDITOR_TRACK_GAIN_LIMIT;
}

function directTrackGeometry(track: NativeTrack, clips: ReadonlyMap<string, NativeClip>, sources: ReadonlyMap<string, NativeSource>,
	sampleRate: number, allowNativeClipGain: boolean): DirectTrack | null {
	let width = 0;
	let hasClipFades = false;
	const spans: Array<Readonly<{ start: number; end: number }>> = [];
	for (const id of track.clipIds ?? []) {
		const clip = clips.get(id), source = clip && sources.get(clip.sourceId);
		if (!clip || !source || source.kind !== 'audio' || source.sampleRate !== sampleRate
			|| (source.channelCount !== 1 && source.channelCount !== 2) || (width && width !== source.channelCount)
			|| !isDirectClipMaterial(clip, source, allowNativeClipGain)) return null;
		width = source.channelCount;
		// Master mute silences this direct route after its clip fades.
		hasClipFades ||= Boolean(clip.fadeInFrames || clip.fadeOutFrames);
		spans.push({ start: clip.timelineStartFrame, end: clip.timelineStartFrame + clip.durationFrames });
	}
	spans.sort((left, right) => left.start - right.start);
	return { width: width || 2, hasAudio: spans.length > 0, hasClipFades,
		overlaps: spans.some((span, index) => index > 0 && span.start < spans[index - 1]!.end) };
}

function isDirectClipMaterial(clip: NativeClip, source: NativeSource, allowNativeClipGain: boolean): clip is NativeClip & Readonly<{ timelineStartFrame: number; durationFrames: number }> {
	const nativeGain = clip.gain === 1 || (allowNativeClipGain && clip.gain >= AUDACITY_ENVELOPE_MINIMUM_VALUE && clip.gain <= AUP4_CLIP_ENVELOPE_MAX);
	return !hasUnverifiedProcessing(clip) && !readMidiClip(clip) && !clip.reversed && !clip.inverted && !clip.pitchCents && clip.speedRatio === 1
		&& !clip.stretchToTempo && clip.warpMap == null && !readClipLoop(clip)
		&& nativeGain && !clip.envelope.length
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
