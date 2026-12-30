/* SPDX-License-Identifier: AGPL-3.0-only */

import type { UnboundInterchangeAudioSource } from './audio-media-kind.ts';
import { normalizeMixerGraphV21, type MixerEdgeV21, type MixerGraphV21 } from './mixer-graph-v21.ts';
import { isSoundscaperProductionProject } from './project-schema-version.ts';
import { MAX_WEB_AUDIO_CHANNELS } from './terminal-channel-widths.ts';
import { readTrackPlaylists } from './track-playlist-records.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

type Data = Readonly<Record<string, unknown>>;
interface RackOwner { readonly effects?: unknown; readonly effectsActive?: unknown }

interface WidthProject extends Data {
	readonly clips: readonly (RackOwner & Readonly<{ id: string; sourceId: string; avLinkId?: unknown }>)[];
	readonly tracks?: readonly (RackOwner & Readonly<{ id: string; clipIds?: readonly string[]; audioFreeze?: unknown }>)[];
	readonly projectBin?: Readonly<{ clips: readonly (RackOwner & Readonly<{ sourceId: string; avLinkId?: unknown }>)[] }>;
}

function isDefaultStereoAssignment(edge: MixerEdgeV21): boolean {
	return edge.kind === 'assignment' && edge.enabled && edge.level === 1 && edge.position === 'post-fader'
		&& edge.channelMap.length === 2 && edge.channelMap[0] === 0 && edge.channelMap[1] === 1;
}

function defaultStereoTrackAssignments(mixer: MixerGraphV21): ReadonlyMap<string, string> {
	const assignments = new Map<string, string>();
	const excluded = new Set<string>();
	for (const edge of mixer.edges) {
		if (edge.source.kind === 'track') {
			if (assignments.has(edge.source.id) || edge.destination.kind !== 'master' || !isDefaultStereoAssignment(edge)) excluded.add(edge.source.id);
			else assignments.set(edge.source.id, edge.id);
		}
		if (edge.destination.kind === 'effect-sidechain' && edge.destination.strip.kind === 'track') excluded.add(edge.destination.strip.id);
	}
	for (const vca of mixer.vcas) for (const member of vca.members) if (member.kind === 'track') excluded.add(member.id);
	for (const id of excluded) assignments.delete(id);
	return assignments;
}

/** Record the default outputs created for a track of one undeclared-width original. */
export function recordOtioStereoAssignmentWitnesses(markers: ReadonlyMap<string, Record<string, unknown>>,
	tracks: readonly Data[], clips: readonly Data[], mixer: MixerGraphV21): void {
	if (markers.size === 0) return;
	const assignments = defaultStereoTrackAssignments(mixer);
	const sources = new Map(clips.map(clip => [clip.id, clip.sourceId]));
	const witnesses = new Map<string, string[]>();
	for (const track of tracks) {
		const clipIds: readonly unknown[] = Array.isArray(track.clipIds) ? track.clipIds : [];
		if (typeof track.id !== 'string' || clipIds.length === 0) continue;
		const edgeId = assignments.get(track.id);
		const sourceId = sources.get(clipIds[0]);
		if (!edgeId || typeof sourceId !== 'string' || !markers.has(sourceId) || !clipIds.every(clipId => sources.get(clipId) === sourceId)) continue;
		const prior = witnesses.get(sourceId);
		if (prior) prior.push(edgeId); else witnesses.set(sourceId, [edgeId]);
	}
	for (const [sourceId, ids] of witnesses) markers.get(sourceId)!.importedStereoAssignments = ids;
}

function hasActiveEffects(owner: RackOwner): boolean {
	const effects: readonly unknown[] = Array.isArray(owner.effects) ? owner.effects : [];
	return owner.effectsActive !== false && effects.some(effect => {
		if (!effect || typeof effect !== 'object') return true;
		return (!('enabled' in effect) || effect.enabled !== false) && (!('bypassed' in effect) || effect.bypassed !== true);
	});
}

/** These defaults use the resolved source width through the existing Soundscaper command reconciler. */
export function admitsOtioWidthRelink(project: WidthProject, source: UnboundInterchangeAudioSource, newWidth: number | undefined): boolean {
	if (source.channelCount !== 2 || typeof newWidth !== 'number' || !isSafeIntegerInRange(newWidth, 1) || newWidth > MAX_WEB_AUDIO_CHANNELS || project.masterChannels !== 2 || !isSoundscaperProductionProject(project)) return false;
	const marker = source.opaqueExtensions['soundscaper.interchange'];
	if (marker.format !== 'otio' || !('importedStereoAssignments' in marker) || !Array.isArray(marker.importedStereoAssignments)
		|| marker.importedStereoAssignments.length === 0) return false;
	const expected = new Set<unknown>(marker.importedStereoAssignments);
	const mixer = normalizeMixerGraphV21(project.mixer);
	const masterEdges = mixer.edges.filter(edge => edge.source.kind === 'master');
	const [master] = masterEdges;
	if (masterEdges.length !== 1 || !master || master.destination.kind !== 'output' || !isDefaultStereoAssignment(master)) return false;
	const outputId = master.destination.id;
	if (!mixer.outputs.some(output => output.id === outputId && output.role === 'main' && output.channelCount === 2)) return false;
	const targetClips = new Set(project.clips.filter(clip => clip.sourceId === source.id).map(clip => clip.id));
	if (targetClips.size === 0) return false;
	const allUses = [...project.clips, ...(project.projectBin?.clips ?? [])];
	if (allUses.some(clip => clip.sourceId === source.id && (clip.avLinkId != null || hasActiveEffects(clip)))) return false;
	const assignments = defaultStereoTrackAssignments(mixer);
	const alternateTracks = new Set(readTrackPlaylists(project).map(playlist => playlist.trackId));
	const takeGroups: readonly unknown[] = Array.isArray(project.takeGroups) ? project.takeGroups : [];
	for (const track of project.tracks ?? []) {
		if (!track.clipIds?.some(id => targetClips.has(id))) continue;
		const assignment = assignments.get(track.id);
		if (!assignment || !expected.has(assignment) || !track.clipIds.every(id => targetClips.has(id))
			|| track.audioFreeze != null || hasActiveEffects(track) || alternateTracks.has(track.id)
			|| takeGroups.some(group => group && typeof group === 'object' && 'trackId' in group && group.trackId === track.id)) return false;
		for (const id of track.clipIds) targetClips.delete(id);
	}
	return targetClips.size === 0;
}
