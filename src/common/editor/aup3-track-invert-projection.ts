/* SPDX-License-Identifier: AGPL-3.0-only */

import { readClipLoop } from './audio-clip-loop.ts';
import { canEncodeAup4NativeRealtimeEffect } from './aup4-effect-profiles.js';
import { readMidiClip, readMidiTrack } from './midi-model.ts';
import { isMixerGraphV21Surface } from './mixer-graph-surface-v21.ts';
import { normalizeMixerGraphV21, type MixerEdgeV21, type MixerGraphV21 } from './mixer-graph-v21.ts';
import { hasProductionMixerProjectAuthority } from './project-schema-version.ts';

interface ExportEffect {
	readonly id: string;
	readonly type: string;
	readonly enabled?: boolean;
	readonly bypassed?: boolean;
	readonly opaqueAudacityNode?: unknown;
}

interface ExportRack {
	readonly effectsActive?: boolean;
	readonly effects?: readonly ExportEffect[];
	readonly opaqueExtensions?: Readonly<Record<string, unknown>>;
}

interface ExportTrack extends ExportRack {
	readonly id: string;
	readonly type: string;
	readonly clipIds?: readonly string[];
}

interface ExportClip extends ExportRack {
	readonly id: string;
	readonly kind: string;
	readonly warpMap?: unknown;
	readonly pitchCents?: number;
	readonly speedRatio?: number;
	readonly stretchToTempo?: boolean;
	readonly linkPitchAndTempo?: boolean;
}

interface ExportProject {
	readonly mixer?: unknown;
	readonly automationLanes?: readonly unknown[];
	readonly tracks: readonly ExportTrack[];
	readonly clips: readonly ExportClip[];
}

function isEnabled(effect: ExportEffect): boolean {
	return effect.enabled !== false && effect.bypassed !== true;
}

function hasOpaqueRack(owner: ExportRack): boolean {
	const opaque = owner.opaqueExtensions;
	return opaque?.effects != null || opaque?.aup4WaveTracks != null
		|| opaque?.aup4WaveClip != null || opaque?.aup4WaveClips != null
		|| (owner.effects?.some(effect => effect.type === 'missing' || effect.opaqueAudacityNode != null) ?? false);
}

function canMovePolarityAcrossClip(clip: ExportClip | undefined): boolean {
	return Boolean(clip?.kind === 'audio' && !hasOpaqueRack(clip) && !readMidiClip(clip)
		&& (clip.effectsActive === false || !clip.effects?.some(isEnabled))
		&& clip.warpMap == null && !readClipLoop(clip) && !clip.pitchCents && !clip.stretchToTempo
		&& !clip.linkPitchAndTempo && (clip.speedRatio ?? 1) === 1);
}

/** A sole Invert can move across clip gain and the track sum of directly routed, ordinary PCM. */
export function planAup3TrackInvert(project: ExportProject): ReadonlyMap<string, number> {
	const result = new Map<string, number>();
	const candidates = project.tracks.filter(track => track.type === 'audio' && track.effectsActive !== false
		&& track.effects?.some(effect => effect.type === 'audacity-invert' && isEnabled(effect)));
	if (!candidates.length || project.automationLanes?.length || !hasProductionMixerProjectAuthority(project)
		|| !isMixerGraphV21Surface(project.mixer)) return result;
	let graph: MixerGraphV21;
	try { graph = normalizeMixerGraphV21(project.mixer); } catch { return result; }
	const routes = new Map<string, MixerEdgeV21[]>();
	for (const edge of graph.edges) {
		if (edge.source.kind !== 'track') continue;
		const existing = routes.get(edge.source.id);
		if (existing) existing.push(edge);
		else routes.set(edge.source.id, [edge]);
	}
	const clips = new Map(project.clips.map(clip => [clip.id, clip]));
	const clipOwners = new Map<string, number>();
	for (const track of project.tracks) {
		for (const id of track.clipIds ?? []) clipOwners.set(id, (clipOwners.get(id) ?? 0) + 1);
	}
	for (const track of candidates) {
		const edges = routes.get(track.id);
		const edge = edges?.[0];
		if (edges?.length !== 1 || edge?.kind !== 'assignment' || edge.destination.kind !== 'master'
			|| edge.position !== 'post-fader' || !edge.enabled || hasOpaqueRack(track) || readMidiTrack(track)
			|| !track.clipIds?.length || !track.clipIds.every(id => clipOwners.get(id) === 1 && canMovePolarityAcrossClip(clips.get(id)))) continue;
		const effects = track.effects ?? [];
		const active = effects.filter(isEnabled);
		const [invert] = active;
		if (active.length !== 1 || invert?.type !== 'audacity-invert' || !canEncodeAup4NativeRealtimeEffect(invert)
			|| effects.some(effect => effect.bypassed === true && effect.enabled !== false)) continue;
		result.set(track.id, effects.indexOf(invert));
	}
	return result;
}
