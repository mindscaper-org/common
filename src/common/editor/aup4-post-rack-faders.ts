/* SPDX-License-Identifier: AGPL-3.0-only */

import { AUP4_EDITOR_POST_RACK_GAIN_LIMIT } from './aup4-profile-values.js';
import { isMixerGraphV21Surface, isMixerTrackSurfaceAssignmentV21 } from './mixer-graph-surface-v21.ts';
import { createDefaultMixerGraphV21, type MixerGraphV21, type MixerStripV21 } from './mixer-graph-v21.ts';
import { resolveTerminalChannelWidths, type TerminalWidthProject } from './terminal-channel-widths.ts';

interface FaderTrack {
	readonly id: string;
	readonly type: string;
	readonly gain?: number;
	readonly clipIds?: readonly string[];
	readonly opaqueExtensions?: Readonly<Record<string, unknown>>;
}

interface LegacyMixer {
	readonly groups: readonly (Omit<MixerStripV21, 'channelCount'> & { readonly envelope: readonly unknown[] })[];
	readonly sends: readonly unknown[];
	readonly routes: Readonly<Record<string, { readonly groupId: string | null; readonly sends: Readonly<Record<string, number>> }>>;
}

interface Project extends Omit<TerminalWidthProject, 'mixer' | 'tracks'> {
	readonly masterChannels: number;
	readonly mixer?: LegacyMixer | MixerGraphV21;
	readonly tracks: readonly FaderTrack[];
	readonly automationLanes?: readonly unknown[];
	readonly metadata?: Readonly<{ adm?: unknown }>;
}

interface FaderProjection {
	readonly gains: ReadonlyMap<string, number>;
	readonly mixer: LegacyMixer | MixerGraphV21;
}

/** Restore native faders only when the imported groups are the sole routing change. */
export function planAudacityPostRackFaders(project: Project): FaderProjection | null {
	const mixer = project.mixer;
	if (project.masterChannels !== 2 || !mixer?.groups?.length || project.automationLanes?.length || project.metadata?.adm != null) return null;
	const groups = new Map(mixer.groups.map(group => [group.id, group]));
	const owners = new Map<string, string>();
	const gains = new Map<string, number>();
	for (const track of project.tracks) {
		const witness = track.opaqueExtensions?.aup4PostRackFader;
		if (track.type !== 'audio' || !witness || typeof witness !== 'object') continue;
		const { ownerTrackId, groupId, groupName } = witness as Readonly<Record<string, unknown>>;
		if (ownerTrackId !== track.id || typeof groupId !== 'string' || owners.has(groupId)) return null;
		const group = groups.get(groupId);
		if (!group || group.name !== groupName || group.color !== '#4f87c8' || group.pan !== 0 || group.mute || group.solo
			|| !group.effectsActive || group.effects.length || ('envelope' in group && group.envelope.length)
			|| ('channelCount' in group && group.channelCount !== 2)) return null;
		const gain = (track.gain ?? 1) * group.gain;
		if (!Number.isFinite(gain) || gain < 0 || gain > AUP4_EDITOR_POST_RACK_GAIN_LIMIT) return null;
		owners.set(groupId, track.id);
		gains.set(track.id, gain);
	}
	if (owners.size !== mixer.groups.length) return null;
	const direct = isMixerGraphV21Surface(mixer) ? restoreDirectAssignments(project, mixer, owners) : restoreLegacyRoutes(mixer, owners);
	return direct && { gains, mixer: direct };
}

function restoreLegacyRoutes(mixer: LegacyMixer, owners: ReadonlyMap<string, string>): LegacyMixer | null {
	const routes = Object.entries(mixer.routes);
	if (mixer.sends.length || routes.length !== owners.size || routes.some(([id, route]) => (
		!route.groupId || owners.get(route.groupId) !== id || Object.keys(route.sends).length
	))) return null;
	return { groups: [], sends: [], routes: {} };
}

function restoreDirectAssignments(project: Project, mixer: MixerGraphV21, owners: ReadonlyMap<string, string>): MixerGraphV21 | null {
	if (mixer.sends.length || mixer.cues.length || mixer.vcas.length) return null;
	const widths = resolveTerminalChannelWidths({ ...project, mixer }, project.masterChannels).tracks;
	const baseline = createDefaultMixerGraphV21(project.tracks.filter(track => track.type === 'audio').map(track => ({
		id: track.id, channelCount: widths.get(track.id) ?? project.masterChannels,
	})), project.masterChannels);
	const directByTrack = new Map(baseline.edges.flatMap(edge => edge.source.kind === 'track' ? [[edge.source.id, edge]] : []));
	const inputGroups = new Set<string>();
	const outputGroups = new Set<string>();
	const edges: MixerGraphV21['edges'][number][] = [];
	for (const edge of mixer.edges) {
		if (edge.source.kind === 'mixer-node' && owners.has(edge.source.id)) {
			const id = edge.source.id;
			if (outputGroups.has(id) || edge.destination.kind !== 'master' || edge.kind !== 'assignment'
				|| edge.position !== 'post-fader' || edge.level !== 1 || !edge.enabled
				|| edge.channelMap.length !== 2 || edge.channelMap[0] !== 0 || edge.channelMap[1] !== 1) return null;
			outputGroups.add(id);
		} else if (edge.destination.kind === 'mixer-node' && owners.has(edge.destination.id)) {
			const id = edge.destination.id, trackId = owners.get(id)!;
			const direct = directByTrack.get(trackId);
			if (inputGroups.has(id) || !direct || !isMixerTrackSurfaceAssignmentV21(mixer, edge, trackId, {
				sourceChannels: widths.get(trackId) ?? project.masterChannels, masterChannels: project.masterChannels,
			})) return null;
			inputGroups.add(id);
			edges.push(direct);
		} else edges.push(edge);
	}
	if (inputGroups.size !== owners.size || outputGroups.size !== owners.size || edges.length !== baseline.edges.length
		|| JSON.stringify(mixer.outputs) !== JSON.stringify(baseline.outputs)) return null;
	const edgesById = new Map(edges.map(edge => [edge.id, edge]));
	return baseline.edges.every(edge => JSON.stringify(edge) === JSON.stringify(edgesById.get(edge.id))) ? baseline : null;
}
