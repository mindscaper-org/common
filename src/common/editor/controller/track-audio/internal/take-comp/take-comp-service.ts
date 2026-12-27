/* SPDX-License-Identifier: AGPL-3.0-only */

import type { AudioEditorCommand, CommandObject } from '../../../../commands/protocol.ts';
import {
	createTakeCompDocumentGroupsV17,
	projectTakeCompDocumentGroupToCore,
	type TakeCompDocumentGroup,
} from '../../../../take-comp-document-v17.ts';
import {
	normalizeTakeCompGroupId,
	normalizeTakeLaneId,
	planCompRegionBoundaryEdit,
	planSharedCompBoundaryEdit,
	planTakeAudition,
	planTakeCompFlatten,
	planTakePromotion,
	type CompRegionBoundaryEditRequest,
	type SharedCompBoundaryEditRequest,
	type TakeAuditionPlan,
	type TakeCompFlattenPlan,
	type TakeCompRegion,
	type TakePromotionRequest,
} from '../../../../take-comp-domain.ts';
import { admitAudioEditorProjectV17TakeGroups } from '../../../../project-v17-validation.ts';
import { readTakeCompProjectGroups, type TakeCompProject } from './take-comp-project.ts';
import { isTakeCompProjectSchema } from '../../../../project-schema-version.ts';
import type { EditorControllerLifetime } from '../../../shared/lifecycle.ts';

export interface TakeLaneAuditionPlan {
	readonly kind: 'audition-lane';
	readonly groupId: string;
	readonly laneId: string;
	readonly takes: readonly TakeAuditionPlan[];
}

export interface PreparedTakeCompFlatten {
	readonly renderPlan: TakeCompFlattenPlan;
	readonly documentSnapshot: TakeCompDocumentGroup;
}

export interface TakeCompFlattenPublication {
	readonly source: CommandObject;
	readonly clip: CommandObject;
}

export interface TakeCompServiceDependencies {
	readonly lifetime: Pick<EditorControllerLifetime, 'assertActive'>;
	getProject(): TakeCompProject;
	editingBlocked(): boolean;
	commit(command: AudioEditorCommand, selection?: Readonly<{ selectTrackId?: string | null; selectClipId?: string | null }>,
		behavior?: Readonly<{ microfadeNewClips: boolean; onCommitted?: () => void }>): unknown;
}

export interface TakeCompService {
	createGroup(group: unknown): unknown;
	updateGroup(groupId: string, group: unknown): unknown;
	removeGroup(groupId: string): unknown;
	auditionTake(groupId: string, takeId: string): TakeAuditionPlan;
	auditionLane(groupId: string, laneId: string): TakeLaneAuditionPlan;
	promoteTake(groupId: string, request: TakePromotionRequest): unknown;
	editCompBoundary(groupId: string, request: CompRegionBoundaryEditRequest): unknown;
	editSharedCompBoundary(groupId: string, request: SharedCompBoundaryEditRequest): unknown;
	prepareFlatten(groupId: string, operationId: string, outputId: string): PreparedTakeCompFlatten;
	prepareWritableFlatten(groupId: string, createId: (prefix: string) => string):
		Readonly<{ project: TakeCompProject; preparation: PreparedTakeCompFlatten }>;
	publishFlatten(preparation: PreparedTakeCompFlatten, publication: TakeCompFlattenPublication, onCommitted?: () => void): unknown;
}

/** Write-gated controller boundary over the serializable V17 take/comp command set. */
export function createTakeCompService(
	dependencies: TakeCompServiceDependencies,
): Readonly<TakeCompService> {
	return Object.freeze({
		createGroup,
		updateGroup,
		removeGroup,
		auditionTake,
		auditionLane,
		promoteTake,
		editCompBoundary,
		editSharedCompBoundary,
		prepareFlatten,
		prepareWritableFlatten,
		publishFlatten,
	});

	function createGroup(groupValue: unknown): unknown {
		const { project, groups: current } = writableDocument();
		const existingIds = new Set(current.map(({ id }) => id));
		const next = createTakeCompDocumentGroupsV17([...current, groupValue], project);
		const group = next.find(({ id }) => !existingIds.has(id));
		if (!group) throw new RangeError('Take group creation requires one fresh stable identity.');
		assertTrackWritable(project, group.trackId);
		return dependencies.commit({ type: 'take-comp/group-add', group: commandObject(group) });
	}

	function updateGroup(groupIdValue: string, groupValue: unknown): unknown {
		const { project, groups: current } = writableDocument();
		const groupId = normalizeTakeCompGroupId(groupIdValue);
		const index = groupIndex(current, groupId);
		const next = createTakeCompDocumentGroupsV17(current.map((group, candidateIndex) => (
			candidateIndex === index ? groupValue : group
		)), project);
		const group = next.find((candidate) => candidate.id === groupId);
		if (!group) throw new RangeError('Take group identity is immutable.');
		assertTrackWritable(project, current[index]!.trackId);
		assertTrackWritable(project, group.trackId);
		return dependencies.commit({
			type: 'take-comp/group-update', groupId, group: commandObject(group),
		});
	}

	function removeGroup(groupIdValue: string): unknown {
		const { project, groups } = writableDocument();
		const group = requireGroup(groups, groupIdValue);
		assertTrackWritable(project, group.trackId);
		return dependencies.commit({ type: 'take-comp/group-remove', groupId: group.id });
	}

	function auditionTake(groupId: string, takeId: string): TakeAuditionPlan {
		const group = readableGroup(groupId);
		return planTakeAudition(projectTakeCompDocumentGroupToCore(group), takeId);
	}

	function auditionLane(groupId: string, laneIdValue: string): TakeLaneAuditionPlan {
		const group = readableGroup(groupId);
		const laneId = normalizeTakeLaneId(laneIdValue);
		if (!group.lanes.some(({ id }) => id === laneId)) {
			throw new ReferenceError(`Take lane ${laneId} does not belong to take group ${group.id}.`);
		}
		const takes = group.takes
			.filter((take) => take.laneId === laneId)
			.map((take) => planTakeAudition(projectTakeCompDocumentGroupToCore(group), take.id));
		return Object.freeze({
			kind: 'audition-lane', groupId: group.id, laneId,
			takes: Object.freeze(takes),
		});
	}

	function promoteTake(groupId: string, request: TakePromotionRequest): unknown {
		return updateCompRegions(groupId, (group) => (
			planTakePromotion(projectTakeCompDocumentGroupToCore(group), request).nextGroup.compRegions
		));
	}

	function editCompBoundary(groupId: string, request: CompRegionBoundaryEditRequest): unknown {
		return updateCompRegions(groupId, (group) => (
			planCompRegionBoundaryEdit(projectTakeCompDocumentGroupToCore(group), request).nextGroup.compRegions
		));
	}

	function editSharedCompBoundary(groupId: string, request: SharedCompBoundaryEditRequest): unknown {
		return updateCompRegions(groupId, (group) => (
			planSharedCompBoundaryEdit(projectTakeCompDocumentGroupToCore(group), request).nextGroup.compRegions
		));
	}

	function prepareFlatten(groupId: string, operationId: string, outputId: string): PreparedTakeCompFlatten {
		return flattenPreparation(readableGroup(groupId), operationId, outputId);
	}

	function prepareWritableFlatten(groupId: string, createId: (prefix: string) => string) {
		const { project, groups } = writableDocument();
		const group = requireGroup(groups, groupId);
		assertTrackWritable(project, group.trackId);
		return {
			project,
			preparation: flattenPreparation(group, createId('take-flatten-operation'), createId('take-flatten-clip')),
		};
	}

	function flattenPreparation(group: TakeCompDocumentGroup, operationId: string, outputId: string): PreparedTakeCompFlatten {
		const renderPlan = planTakeCompFlatten(
			projectTakeCompDocumentGroupToCore(group),
			{ operationId, outputId },
		);
		return Object.freeze({ renderPlan, documentSnapshot: group });
	}

	function publishFlatten(
		preparation: PreparedTakeCompFlatten,
		publication: TakeCompFlattenPublication,
		onCommitted?: () => void,
	): unknown {
		const { project, groups } = writableDocument();
		const group = requireGroup(groups, preparation.renderPlan.groupId);
		assertTrackWritable(project, group.trackId);
		return dependencies.commit({
			type: 'take-comp/flatten',
			groupId: preparation.renderPlan.groupId,
			operationId: preparation.renderPlan.operationId,
			outputId: preparation.renderPlan.outputId,
			preFlattenSnapshot: commandObject(preparation.documentSnapshot),
			source: publication.source,
			clip: publication.clip,
		}, {}, { microfadeNewClips: false, onCommitted });
	}

	function updateCompRegions(
		groupId: string,
		plan: (group: TakeCompDocumentGroup) => readonly TakeCompRegion[],
	): unknown {
		const { project, groups } = writableDocument();
		const group = requireGroup(groups, groupId);
		assertTrackWritable(project, group.trackId);
		const next = { ...group, compRegions: plan(group) };
		return dependencies.commit({
			type: 'take-comp/group-update', groupId: group.id, group: commandObject(next),
		});
	}

	function readableGroup(groupId: string): TakeCompDocumentGroup {
		dependencies.lifetime.assertActive();
		return requireGroup(readDocument().groups, groupId);
	}

	function writableDocument() {
		dependencies.lifetime.assertActive();
		if (dependencies.editingBlocked()) throw new RangeError('Editing is blocked.');
		return readDocument();
	}

	function readDocument() {
		const project = dependencies.getProject();
		const schemaVersion = project.schemaVersion;
		if (!isTakeCompProjectSchema(project)) {
			throw new RangeError(`Take comps require the current project authority, received ${String(schemaVersion)}.`);
		}
		const groups = schemaVersion === 17
			? admitAudioEditorProjectV17TakeGroups(project) : readTakeCompProjectGroups(project);
		return { project, groups };
	}
}

function requireGroup(groups: readonly TakeCompDocumentGroup[], groupIdValue: string): TakeCompDocumentGroup {
	const groupId = normalizeTakeCompGroupId(groupIdValue);
	const index = groupIndex(groups, groupId);
	return groups[index]!;
}

function groupIndex(groups: readonly TakeCompDocumentGroup[], groupId: string): number {
	const index = groups.findIndex((candidate) => candidate.id === groupId);
	if (index < 0) throw new ReferenceError(`Unknown take group: ${groupId}.`);
	return index;
}

function assertTrackWritable(project: TakeCompProject, trackId: string): void {
	const track = project.tracks.find((candidate) => candidate.id === trackId);
	if (!track) throw new ReferenceError(`Unknown take group track: ${trackId}.`);
	if (track.locked === true) throw new RangeError(`Track ${trackId} is locked.`);
}

function commandObject(value: object): CommandObject {
	return value as unknown as CommandObject;
}
