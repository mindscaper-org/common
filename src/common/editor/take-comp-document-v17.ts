/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	TAKE_COMP_MAXIMUM_ENTITIES, closedRecord, denseArray, stableId,
	type TakeCompDataRecord as DataRecord,
} from './internal/take-comp-validation.ts';
import {
	normalizeTakeCompGroup,
	type TakeCompGroup,
	type TakeCompTake,
	type TakeId,
	type TakeLaneId,
} from './take-comp-domain.ts';
import { compareCodeUnits as compareText } from './code-unit-order.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';
import { isEnumerableDataPropertyDescriptor } from '../foundation/data-property-descriptor.ts';

export interface TakeCompDocumentTake extends TakeCompTake {
	readonly sourceId: string;
	readonly startSample: number;
	readonly endSample: number;
	readonly sourceStartSample: number;
}

export interface TakeCompDocumentGroup extends Omit<TakeCompGroup, 'takes'> {
	readonly sequenceId: string;
	readonly trackId: string;
	readonly takes: readonly TakeCompDocumentTake[];
}

const admittedCoreGroups = new WeakMap<TakeCompDocumentGroup, TakeCompGroup>();

/** Project persisted media-enriched take state onto the pure comp-planning domain. */
export function projectTakeCompDocumentGroupToCore(group: TakeCompDocumentGroup): TakeCompGroup {
	return admittedCoreGroups.get(group) ?? {
		id: group.id,
		startSample: group.startSample,
		endSample: group.endSample,
		laneOrder: group.laneOrder,
		lanes: group.lanes,
		takes: group.takes.map(({ id, laneId }) => ({ id, laneId })),
		compRegions: group.compRegions,
	};
}

interface DocumentContext {
	readonly sources: ReadonlyMap<string, DataRecord>;
	readonly sourceFrames: Map<string, number>;
	readonly tracks: ReadonlyMap<string, DataRecord>;
	readonly sequences: ReadonlyMap<string, Readonly<{ index: number; trackRanks: ReadonlyMap<string, number> }>>;
}

/** Normalize the complete schema-V17 take graph against project media ownership. */
export function createTakeCompDocumentGroupsV17(
	value: unknown,
	project: Readonly<Record<string, unknown>>,
): readonly TakeCompDocumentGroup[] {
	return normalizeDocumentGroups(denseArray(value, 'project.takeGroups', 'document'), project);
}

function normalizeDocumentGroups(
	values: readonly unknown[],
	project: Readonly<Record<string, unknown>>,
): readonly TakeCompDocumentGroup[] {
	const context = documentContext(project, values.length > 0);
	if (!values.length) return Object.freeze([]);
	const groups = values.map((candidate, index) => normalizeDocumentGroup(
		candidate,
		`project.takeGroups[${index}]`,
		context,
	));
	groups.sort((left, right) => compareGroups(left, right, context));
	validateGlobalGraph(groups);
	return Object.freeze(groups);
}

/** Validate that persisted V17 state is already in its one canonical ordering. */
export function validateTakeCompDocumentGroupsV17(
	value: unknown,
	project: Readonly<Record<string, unknown>>,
): value is readonly TakeCompDocumentGroup[] {
	admitCanonicalTakeCompDocumentGroupsV17(value, project);
	return true;
}

export function admitCanonicalTakeCompDocumentGroupsV17(
	value: unknown,
	project: Readonly<Record<string, unknown>>,
): readonly TakeCompDocumentGroup[] {
	const values = denseArray(value, 'project.takeGroups', 'document');
	const normalized = normalizeDocumentGroups(values, project);
	if (!equivalentData(values, normalized)) {
		throw new RangeError('project.takeGroups must use canonical lane, take, region, and group ordering.');
	}
	return normalized;
}

function normalizeDocumentGroup(
	value: unknown,
	name: string,
	context: DocumentContext,
): TakeCompDocumentGroup {
	const input = closedRecord(value, name, [
		'id', 'sequenceId', 'trackId', 'startSample', 'endSample',
		'laneOrder', 'lanes', 'takes', 'compRegions',
	]);
	const sequenceId = stableId(input.sequenceId, `${name}.sequenceId`);
	const trackId = stableId(input.trackId, `${name}.trackId`);
	const track = context.tracks.get(trackId);
	if (!track) throw new ReferenceError(`${name} references missing track ${trackId}.`);
	if (dataValue(track, 'type', `track ${trackId}`) !== 'audio') {
		throw new RangeError(`${name} requires an audio track.`);
	}
	const sequence = context.sequences.get(sequenceId);
	if (!sequence) throw new ReferenceError(`${name} references missing sequence ${sequenceId}.`);
	if (!sequence.trackRanks.has(trackId)) {
		throw new RangeError(`${name} track ${trackId} does not belong to sequence ${sequenceId}.`);
	}

	const takeValues = denseArray(input.takes, `${name}.takes`, 'document');
	const enrichedById = new Map<string, TakeCompDocumentTake>();
	const coreTakes = takeValues.map((candidate, index) => {
		const takeName = `${name}.takes[${index}]`;
		const take = closedRecord(candidate, takeName, [
			'id', 'laneId', 'sourceId', 'startSample', 'endSample', 'sourceStartSample',
		]);
		const id = stableId(take.id, `${takeName}.id`) as TakeId;
		const laneId = stableId(take.laneId, `${takeName}.laneId`) as TakeLaneId;
		const sourceId = take.sourceId as string;
		const sourceFrameCount = context.sourceFrames.get(sourceId) ?? readTakeSourceFrames(context, sourceId, takeName);
		const startSample = safeInteger(take.startSample, 0, `${takeName}.startSample`);
		const endSample = safeInteger(take.endSample, 0, `${takeName}.endSample`);
		const sourceStartSample = safeInteger(take.sourceStartSample, 0, `${takeName}.sourceStartSample`);
		if (endSample <= startSample) throw new RangeError(`${takeName} must have positive extent.`);
		if (endSample - startSample > sourceFrameCount - sourceStartSample) {
			throw new RangeError(`${takeName} exceeds source bounds.`);
		}
		const enriched = Object.freeze({
			id, laneId, sourceId, startSample, endSample, sourceStartSample,
		});
		if (enrichedById.has(id)) throw new RangeError(`Duplicate take ID ${id}.`);
		enrichedById.set(id, enriched);
		return { id, laneId };
	});

	const core = normalizeTakeCompGroup({
		id: input.id,
		startSample: input.startSample,
		endSample: input.endSample,
		laneOrder: input.laneOrder,
		lanes: input.lanes,
		takes: coreTakes,
		compRegions: input.compRegions,
	});
	const takes = core.takes.map(({ id }) => enrichedById.get(id)!);
	for (const take of takes) {
		if (take.startSample < core.startSample || take.endSample > core.endSample) {
			throw new RangeError(`Take ${take.id} must remain within take group ${core.id}.`);
		}
	}
	for (const region of core.compRegions) {
		const take = enrichedById.get(region.takeId)!;
		if (region.startSample < take.startSample || region.endSample > take.endSample) {
			throw new RangeError(`Comp region ${region.id} must remain within its available take span.`);
		}
	}
	const group = Object.freeze({
		id: core.id,
		sequenceId,
		trackId,
		startSample: core.startSample,
		endSample: core.endSample,
		laneOrder: core.laneOrder,
		lanes: core.lanes,
		takes: Object.freeze(takes),
		compRegions: core.compRegions,
	});
	admittedCoreGroups.set(group, core);
	return group;
}

function readTakeSourceFrames(context: DocumentContext, sourceId: string, takeName: string): number {
	const source = context.sources.get(sourceId);
	if (!source) throw new ReferenceError(`${takeName} references missing source ${stableId(sourceId, `${takeName}.sourceId`)}.`);
	const name = `source ${sourceId}`;
	if (dataValue(source, 'kind', name) !== 'audio') throw new RangeError(`${takeName} requires an audio source.`);
	const frames = safeInteger(dataValue(source, 'frameCount', name), 1, `${name}.frameCount`);
	context.sourceFrames.set(sourceId, frames);
	return frames;
}

function documentContext(project: Readonly<Record<string, unknown>>, indexTrackRanks: boolean): DocumentContext {
	const sources = dataRecords(dataValue(project, 'sources', 'project'), 'project.sources');
	const tracks = dataRecords(dataValue(project, 'tracks', 'project'), 'project.tracks');
	const sequences = dataRecords(dataValue(project, 'sequences', 'project'), 'project.sequences');
	const sourceMap = uniqueRecordMap(sources, 'source');
	const trackMap = uniqueRecordMap(tracks, 'track');
	const sequenceIndex = new Map<string, { index: number; trackRanks: ReadonlyMap<string, number> }>();
	for (const [index, sequence] of sequences.entries()) {
		const sequenceId = stableId(dataValue(sequence, 'id', 'project sequence'), 'sequence ID');
		if (sequenceIndex.has(sequenceId)) throw new RangeError(`Duplicate sequence ID ${sequenceId}.`);
		const trackRanks = new Map<string, number>();
		sequenceIndex.set(sequenceId, { index, trackRanks });
		const ids = denseArray(dataValue(sequence, 'trackIds', `sequence ${sequenceId}`), `sequence ${sequenceId}.trackIds`, 'document');
		for (const [rank, value] of ids.entries()) {
			if (typeof value !== 'string' || !trackMap.has(value)) {
				const trackId = stableId(value, `sequence ${sequenceId}.trackIds[${rank}]`);
				throw new ReferenceError(`Sequence ${sequenceId} references missing track ${trackId}.`);
			}
			if (indexTrackRanks) trackRanks.set(value, rank);
		}
	}
	return { sources: sourceMap, sourceFrames: new Map(), tracks: trackMap, sequences: sequenceIndex };
}

function validateGlobalGraph(groups: readonly TakeCompDocumentGroup[]): void {
	const identities = new Set<string>();
	const previousByTrack = new Map<string, TakeCompDocumentGroup>();
	function admitIdentity(id: string): void {
		if (identities.size === TAKE_COMP_MAXIMUM_ENTITIES) {
			throw new RangeError(`Take comp document exceeds ${TAKE_COMP_MAXIMUM_ENTITIES} identities.`);
		}
		if (identities.has(id)) throw new RangeError(`Duplicate take/comp identity ${id}.`);
		identities.add(id);
	}
	for (const group of groups) {
		admitIdentity(group.id);
		for (const { id } of group.lanes) admitIdentity(id);
		for (const { id } of group.takes) admitIdentity(id);
		for (const { id } of group.compRegions) admitIdentity(id);
		const key = `${group.sequenceId}\u0000${group.trackId}`;
		const previous = previousByTrack.get(key);
		if (previous && group.startSample < previous.endSample) {
			throw new RangeError(`Take groups ${previous.id} and ${group.id} overlap on track ${group.trackId}.`);
		}
		previousByTrack.set(key, group);
	}
}

function compareGroups(
	left: TakeCompDocumentGroup,
	right: TakeCompDocumentGroup,
	context: DocumentContext,
): number {
	const leftSequence = context.sequences.get(left.sequenceId)!;
	const rightSequence = context.sequences.get(right.sequenceId)!;
	return (leftSequence.index - rightSequence.index)
		|| (leftSequence.trackRanks.get(left.trackId)! - rightSequence.trackRanks.get(right.trackId)!)
		|| left.startSample - right.startSample
		|| compareText(left.id, right.id);
}

function uniqueRecordMap(values: readonly DataRecord[], label: string): ReadonlyMap<string, DataRecord> {
	const result = new Map<string, DataRecord>();
	for (const value of values) {
		const id = stableId(dataValue(value, 'id', label), `${label} ID`);
		if (result.has(id)) throw new RangeError(`Duplicate ${label} ID ${id}.`);
		result.set(id, value);
	}
	return result;
}

function dataRecords(value: unknown, name: string): readonly DataRecord[] {
	const records = denseArray(value, name, 'document');
	for (let index = 0; index < records.length; index += 1) {
		const entry = records[index];
		if (!isNonArrayObject(entry)) {
			throw new TypeError(`${name}[${index}] must be an object.`);
		}
	}
	return records as readonly DataRecord[];
}

function dataValue(value: DataRecord, key: string, name: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!isEnumerableDataPropertyDescriptor(descriptor)) {
		throw new TypeError(`${name}.${key} must be an enumerable data property.`);
	}
	return descriptor.value;
}

function safeInteger(value: unknown, minimum: number, name: string): number {
	if (!Number.isSafeInteger(value) || Number(value) < minimum) {
		throw new RangeError(`${name} must be a safe integer of at least ${minimum}.`);
	}
	return Number(value);
}

function equivalentData(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
	const equalOwnValue = (key: string) => {
		const field = Object.getOwnPropertyDescriptor(left, key);
		return Boolean(isEnumerableDataPropertyDescriptor(field)
			&& equivalentData(field.value, (right as DataRecord)[key]));
	};
	if (Array.isArray(left) || Array.isArray(right)) {
		return Array.isArray(left) && Array.isArray(right)
			&& Object.getOwnPropertyDescriptor(left, 'length')?.value === right.length
			&& right.every((_, index) => equalOwnValue(String(index)));
	}
	const leftKeys = Object.keys(left);
	return leftKeys.length === Object.keys(right).length
		&& leftKeys.every((key) => Object.hasOwn(right, key) && equalOwnValue(key));
}
