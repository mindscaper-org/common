/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAudioPreviewProject } from '../../../../engine/audio-preview-project.ts';
import type { EngineProject } from '../../../../engine/types.ts';
import type { TakeCompDocumentGroup, TakeCompDocumentTake } from '../../../../take-comp-document-v17.ts';
import { readTakeCompProjectGroups, type TakeCompProject } from './take-comp-project.ts';

export function selectTakeCompPreviewTakes(
	project: TakeCompProject, groupId: string, takeIds: readonly string[],
): Readonly<{ group: TakeCompDocumentGroup; takes: readonly TakeCompDocumentTake[] }> {
	const group = readTakeCompProjectGroups(project).find(candidate => candidate.id === groupId);
	if (!group) throw new ReferenceError(`Unknown take group: ${groupId}.`);
	const pending = new Set(takeIds);
	const selected = new Map<string, TakeCompDocumentTake>();
	for (const take of group.takes) {
		if (pending.delete(take.id)) selected.set(take.id, take);
		if (!pending.size) break;
	}
	const takes = takeIds.map(id => {
		const take = selected.get(id);
		if (!take) throw new ReferenceError(`Unknown take: ${id}.`);
		return take;
	});
	return { group, takes };
}

export function createTakeCompPreviewProject(
	project: TakeCompProject,
	group: TakeCompDocumentGroup,
	takes: readonly TakeCompDocumentTake[],
	createId: (prefix: string) => string,
): EngineProject {
	const sourceNames = new Map<string, string | undefined>();
	for (const { sourceId } of takes) sourceNames.set(sourceId, undefined);
	const sources = project.sources.filter(({ id, name }) => {
		if (!sourceNames.has(id)) return false;
		sourceNames.set(id, name);
		return true;
	});
	const clips = takes.map((take) => ({
		id: createId('take-preview-clip'),
		sourceId: take.sourceId,
		title: String(sourceNames.get(take.sourceId) ?? take.id),
		timelineStartFrame: take.startSample - group.startSample,
		sourceStartFrame: take.sourceStartSample,
		sourceDurationFrames: take.endSample - take.startSample,
		durationFrames: take.endSample - take.startSample,
		groupId: null,
		avLinkId: null,
		binItemId: null,
	}));
	const track = {
		id: createId('take-preview-track'),
		name: 'Take preview',
		clipIds: clips.map(({ id }) => id),
		armed: false,
		effects: [],
		gain: 1,
		pan: 0,
		mute: false,
		solo: false,
	};
	return createAudioPreviewProject({
		title: 'Take preview',
		sampleRate: project.sampleRate,
		sources,
		clips,
		tracks: [track],
	});
}
