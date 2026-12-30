/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUP4_EDITOR_POST_RACK_GAIN_LIMIT, AUP4_EDITOR_TRACK_GAIN_LIMIT, Aup4Error } from './aup4-profile-values.js';
import { isMixerGraphV21Surface, isMixerTrackSurfaceAssignmentV21 } from './mixer-graph-surface-v21.ts';
import { createDefaultMixerGraphV21, MIXER_GRAPH_V21_MAX_ITEMS, normalizeMixerGraphV21, type MixerEdgeV21, type MixerGraphV21 } from './mixer-graph-v21.ts';
import type { ProjectDocumentLegacyMixer } from './project-document-body-types.ts';
import { resolveTerminalChannelWidths, type TerminalWidthProject } from './terminal-channel-widths.ts';
import { isFiniteNumber } from '../foundation/scalar-admission.ts';

interface FaderTrack {
	readonly id: string;
	readonly type: string;
	readonly gain?: number;
	readonly clipIds?: readonly string[];
	readonly opaqueExtensions?: Readonly<Record<string, unknown>>;
}

interface Project extends Omit<TerminalWidthProject, 'mixer' | 'tracks'> {
	readonly masterChannels: number;
	readonly mixer?: ProjectDocumentLegacyMixer | MixerGraphV21;
	readonly tracks: readonly FaderTrack[];
	readonly automationLanes?: readonly unknown[];
	readonly metadata?: Readonly<{ adm?: unknown }>;
}

interface FaderProjection {
	readonly gains: ReadonlyMap<string, number>;
	readonly mixer: ProjectDocumentLegacyMixer | MixerGraphV21;
	readonly stages: ReadonlyMap<string, FaderStage>;
}

export interface FaderStage {
	readonly level: number;
	readonly followingGroupId?: string;
}

/** Restore native faders only when the imported groups are the sole routing change. */
export function planAudacityPostRackFaders(project: Project): FaderProjection | null {
	const mixer = project.mixer;
	if (project.masterChannels !== 2 || !mixer?.groups?.length || project.automationLanes?.length || project.metadata?.adm != null) return null;
	const graph = isMixerGraphV21Surface(mixer) ? mixer : null;
	const groups = new Map(mixer.groups.map(group => [group.id, group]));
	const owners = new Map<string, string>();
	const followingIds = new Set<string>();
	const expectedOutputs = new Map<string, string | undefined>();
	const pathByTrack = new Map<string, readonly string[]>();
	const gains = new Map<string, number>();
	const stages = new Map<string, FaderStage>();
	for (const track of project.tracks) {
		const witness = track.opaqueExtensions?.aup4PostRackFader;
		if (track.type !== 'audio' || !witness || typeof witness !== 'object') continue;
		const { ownerTrackId, groupId, groupName, outputLevel = 1, followingGroupId } = witness as Readonly<Record<string, unknown>>;
		if (ownerTrackId !== track.id || typeof groupId !== 'string' || owners.has(groupId)
			|| !isFiniteNumber(outputLevel) || outputLevel < 1 || outputLevel > AUP4_EDITOR_TRACK_GAIN_LIMIT ** 2
			|| (outputLevel > AUP4_EDITOR_TRACK_GAIN_LIMIT) !== (typeof followingGroupId === 'string')) return null;
		const group = groups.get(groupId);
		if (!group || group.name !== groupName || !isNeutralGroup(group)
			|| ('envelope' in group && !hasStaticOutputLevel(group.envelope, outputLevel))) return null;
		const next = typeof followingGroupId === 'string' ? followingGroupId : undefined;
		if (next !== undefined) {
			if (next === groupId || followingIds.has(next)) return null;
			const following = groups.get(next);
			if (graph ? !following || following.name !== followingFaderGroupName(group.name) || !isNeutralGroup(following) : following) return null;
			followingIds.add(next);
			if (graph) expectedOutputs.set(next, undefined);
		}
		owners.set(groupId, track.id);
		expectedOutputs.set(groupId, next);
		pathByTrack.set(track.id, next === undefined ? [groupId] : [groupId, next]);
		gains.set(track.id, graph ? track.gain ?? 1 : (track.gain ?? 1) * group.gain * outputLevel);
		if (outputLevel > 1) stages.set(groupId, { level: outputLevel, followingGroupId: next });
	}
	if (owners.size + (graph ? followingIds.size : 0) !== mixer.groups.length || [...followingIds].some(id => owners.has(id))) return null;
	const projection = graph ? restoreDirectAssignments(project, graph, owners, expectedOutputs) : null;
	const direct = graph ? projection?.mixer : restoreLegacyRoutes(mixer as ProjectDocumentLegacyMixer, owners);
	if (!direct) return null;
	for (const [trackId, baseGain] of gains) {
		let gain = baseGain;
		let hasSilentStage = Math.fround(baseGain) === 0;
		if (projection) for (const id of pathByTrack.get(trackId)!) {
			const groupGain = groups.get(id)!.gain, level = projection.levels.get(id)!;
			gain *= groupGain;
			gain *= level;
			hasSilentStage ||= Math.fround(groupGain) === 0 || Math.fround(level) === 0;
		}
		if (!Number.isFinite(gain) || gain < 0 || gain > AUP4_EDITOR_POST_RACK_GAIN_LIMIT) return null;
		if (projection && hasSilentStage !== (Math.fround(gain) === 0)) return null;
		gains.set(trackId, gain);
	}
	return { gains, mixer: direct, stages };
}

function isNeutralGroup(group: NonNullable<Project['mixer']>['groups'][number]): boolean {
	return group.color === '#4f87c8' && group.pan === 0 && !group.mute && !group.solo
		&& group.effectsActive && group.effects.length === 0 && (!('channelCount' in group) || group.channelCount === 2);
}

function followingFaderGroupName(name: string): string {
	return `${name.slice(0, 1010)} (fader gain)`;
}

function hasStaticOutputLevel(envelope: readonly Readonly<{ frame: number; value: number }>[], level: number): boolean {
	if (level === 1) return envelope.length === 0;
	return envelope.length === 1 && envelope[0]?.frame === 0 && envelope[0].value === level;
}

function restoreLegacyRoutes(mixer: ProjectDocumentLegacyMixer, owners: ReadonlyMap<string, string>): ProjectDocumentLegacyMixer | null {
	const routes = Object.entries(mixer.routes);
	if (mixer.sends.length || routes.length !== owners.size || routes.some(([id, route]) => (
		!route.groupId || owners.get(route.groupId) !== id || Object.keys(route.sends).length
	))) return null;
	return { groups: [], sends: [], routes: {} };
}

function restoreDirectAssignments(project: Project, mixer: MixerGraphV21, owners: ReadonlyMap<string, string>,
	expectedOutputs: ReadonlyMap<string, string | undefined>): { mixer: MixerGraphV21; levels: ReadonlyMap<string, number> } | null {
	if (mixer.sends.length || mixer.cues.length || mixer.vcas.length) return null;
	const widths = resolveTerminalChannelWidths({ ...project, mixer }, project.masterChannels).tracks;
	const baseline = createDefaultMixerGraphV21(project.tracks.filter(track => track.type === 'audio').map(track => ({
		id: track.id, channelCount: widths.get(track.id) ?? project.masterChannels,
	})), project.masterChannels);
	const directByTrack = new Map(baseline.edges.flatMap(edge => edge.source.kind === 'track' ? [[edge.source.id, edge]] : []));
	const inputGroups = new Set<string>();
	const levels = new Map<string, number>();
	const edges: MixerGraphV21['edges'][number][] = [];
	for (const edge of mixer.edges) {
		if (edge.source.kind === 'mixer-node' && expectedOutputs.has(edge.source.id)) {
			const id = edge.source.id;
			const target = expectedOutputs.get(id);
			const targetMatches = target === undefined ? edge.destination.kind === 'master'
				: edge.destination.kind === 'mixer-node' && edge.destination.id === target;
			if (levels.has(id) || !targetMatches || edge.kind !== 'assignment'
				|| edge.position !== 'post-fader' || !Number.isFinite(edge.level) || edge.level < 0 || edge.level > AUP4_EDITOR_TRACK_GAIN_LIMIT || !edge.enabled
				|| edge.channelMap.length !== 2 || edge.channelMap[0] !== 0 || edge.channelMap[1] !== 1) return null;
			levels.set(id, edge.level);
		} else if (edge.destination.kind === 'mixer-node' && expectedOutputs.has(edge.destination.id)) {
			const id = edge.destination.id, trackId = owners.get(id);
			if (!trackId) return null;
			const direct = directByTrack.get(trackId);
			if (inputGroups.has(id) || !direct || !isMixerTrackSurfaceAssignmentV21(mixer, edge, trackId, {
				sourceChannels: widths.get(trackId) ?? project.masterChannels, masterChannels: project.masterChannels,
			})) return null;
			inputGroups.add(id);
			edges.push(direct);
		} else edges.push(edge);
	}
	if (inputGroups.size !== owners.size || levels.size !== expectedOutputs.size || edges.length !== baseline.edges.length
		|| JSON.stringify(mixer.outputs) !== JSON.stringify(baseline.outputs)) return null;
	const edgesById = new Map(edges.map(edge => [edge.id, edge]));
	return baseline.edges.every(edge => JSON.stringify(edge) === JSON.stringify(edgesById.get(edge.id))) ? { mixer: baseline, levels } : null;
}

/** Promote the verified legacy constant to ordinary production graph gain controls. */
export function applyAudacityPostRackFaderStages(mixer: MixerGraphV21, stages: ReadonlyMap<string, FaderStage>): MixerGraphV21 {
	const followingCount = [...stages.values()].filter(stage => stage.followingGroupId !== undefined).length;
	if (mixer.groups.length + followingCount > MIXER_GRAPH_V21_MAX_ITEMS || mixer.edges.length + followingCount > MIXER_GRAPH_V21_MAX_ITEMS) {
		throw new Aup4Error('The Audacity post-rack faders require more mixer groups or assignments than the editor can hold.', 'UNSUPPORTED_TRACK_GAIN');
	}
	const groups = new Map(mixer.groups.map(group => [group.id, group]));
	const extra: MixerEdgeV21[] = [];
	const edges = mixer.edges.map(edge => {
		if (edge.source.kind !== 'mixer-node' || edge.kind !== 'assignment' || edge.destination.kind !== 'master') return edge;
		const stage = stages.get(edge.source.id);
		if (!stage) return edge;
		const next = stage.followingGroupId;
		if (next === undefined) return { ...edge, level: stage.level };
		const group = groups.get(edge.source.id)!;
		groups.set(next, { ...group, id: next, name: followingFaderGroupName(group.name), gain: stage.level / AUP4_EDITOR_TRACK_GAIN_LIMIT });
		const source = { kind: 'mixer-node', id: next } as const;
		extra.push({ ...edge, id: `assignment:mixer-node:${next}:master`, source });
		return { ...edge, destination: source, level: AUP4_EDITOR_TRACK_GAIN_LIMIT };
	});
	return normalizeMixerGraphV21({ ...mixer, groups: [...groups.values()], edges: [...edges, ...extra] });
}
