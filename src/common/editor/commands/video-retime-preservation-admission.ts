/* SPDX-License-Identifier: AGPL-3.0-only */

import type { CurrentAudioEditorMutationCommandV2 } from './clipboard-command-v2.ts';
import { TEMPO_SIGNATURE_COMMAND_TYPES } from './tempo-signature.ts';
import {
	createRuntimeProjectionContext,
	resolveRuntimeClipProjection,
	type RuntimeClipProject,
} from '../runtime-clip-projection.ts';
import { isVideoRetimeCurveProjectSchema } from '../project-schema-version.ts';
import { createRecursiveBinarySnapshotAuthority } from './recursive-binary-snapshot.ts';
import { isNonArrayObject } from '../../foundation/non-array-object.ts';
import { isDataPropertyDescriptor } from '../../foundation/data-property-descriptor.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

type DataRecord = Record<string, unknown>;
type SnapshotValue = unknown;
type ClipStore = 'timeline' | 'project-bin';
type Relationship = 'groupId' | 'avLinkId' | 'binItemId';
const EMPTY_MEMBERS: readonly string[] = Object.freeze([]);

const DERIVED_VIDEO_FIELDS = new Set([
	'timelineStartFrame', 'timelineEndFrame', 'durationFrames',
	'sourceStartFrame', 'sourceEndFrame', 'sourceDurationFrames',
	'sequenceEndFrame', 'coordinateDomain',
]);

interface ClipEntry {
	readonly id: string;
	readonly store: ClipStore;
	readonly clip: DataRecord;
}

interface SnapshotContext {
	readonly retimed: ReadonlyMap<string, ClipEntry>;
	readonly sources: ReadonlyMap<string, SnapshotValue>;
	readonly sequence: ReturnType<typeof createRuntimeProjectionContext>['lookupSequence'];
	resolve(clip: DataRecord): Readonly<DataRecord>;
	trackOwners(clipId: string): readonly string[];
	members(field: Relationship, id: string | null): readonly string[];
}

interface RetimeBaseline {
	readonly raw: SnapshotValue;
	readonly persisted: SnapshotValue;
}

export interface VideoRetimePreservationAdmission {
	beforeCommand(project: unknown, command: CurrentAudioEditorMutationCommandV2): void;
	afterCommand(project: unknown, command?: CurrentAudioEditorMutationCommandV2): void;
	assertPersistedResult(project: unknown): void;
}

const NO_ADMISSION: Readonly<VideoRetimePreservationAdmission> = Object.freeze({
	beforeCommand: () => undefined,
	afterCommand: () => undefined,
	assertPersistedResult: () => undefined,
});

/** Freeze every transaction-start V16 retime curve while authoring is unavailable. */
export function createVideoRetimePreservationAdmission(
	persistedBaseValue: unknown,
	commandProjectionValue: unknown,
): Readonly<VideoRetimePreservationAdmission> {
	const persistedBase = record(persistedBaseValue, 'persisted project');
	if (!isVideoRetimeCurveProjectSchema(persistedBase)) return NO_ADMISSION;
	const commandProjection = record(commandProjectionValue, 'command project');
	const persistedContext = createContext(persistedBase, false);
	const rawContext = createContext(commandProjection, true);
	const persistedEntries = persistedContext.retimed;
	const rawEntries = rawContext.retimed;
	if (persistedEntries.size !== rawEntries.size) refuseSet();
	const baselines = new Map<string, RetimeBaseline>();
	for (const entry of persistedEntries.values()) {
		const rawEntry = rawEntries.get(entry.id);
		if (!rawEntry) refuseSet();
		baselines.set(entry.id, Object.freeze({
			raw: protectedClipSnapshot(rawContext, rawEntry),
			persisted: protectedClipSnapshot(persistedContext, entry),
		}));
	}

	function beforeCommand(_projectValue: unknown, command: CurrentAudioEditorMutationCommandV2): void {
		if (commandIntroducesRetimeState(command)) refuseSet();
		const subject = protectedCommandSubject(command, baselines, persistedContext.sources);
		if (subject !== null) refuse(subject);
	}

	function afterCommand(projectValue: unknown, command?: CurrentAudioEditorMutationCommandV2): void {
		// Selection and musical maps leave raw video geometry, source and ownership unchanged.
		if (command?.type === 'selection/set' || TEMPO_SIGNATURE_COMMAND_TYPES.some(type => type === command?.type)) return;
		assertContext(createContext(record(projectValue, 'command project'), true), 'raw');
	}

	function assertPersistedResult(projectValue: unknown): void {
		assertContext(createContext(record(projectValue, 'persisted project'), false), 'persisted');
	}

	function assertContext(context: SnapshotContext, mode: 'raw' | 'persisted'): void {
		const actualEntries = context.retimed;
		if (actualEntries.size !== baselines.size) refuseSet();
		for (const [id, baseline] of baselines) {
			const entry = actualEntries.get(id);
			if (!entry) refuse(id);
			const expected = mode === 'raw' ? baseline.raw : baseline.persisted;
			if (!sameSnapshot(protectedClipSnapshot(context, entry), expected)) refuse(id);
		}
	}

	return Object.freeze({ beforeCommand, afterCommand, assertPersistedResult });
}

function commandIntroducesRetimeState(command: CurrentAudioEditorMutationCommandV2): boolean {
	switch (command.type) {
		case 'clip/add':
		case 'project-bin/add':
			return hasV2RetimeMap(command.clip);
		case 'clip/update':
		case 'project-bin/update':
			return hasV2RetimeMap(command.changes);
		case 'clip/overwrite':
			return hasV2RetimeMap(command.changes);
		case 'clip/transform-many':
			return command.transforms.some(({ changes }) => hasV2RetimeMap(changes));
		case 'project-bin/place':
			return command.placements?.some(hasV2RetimeMap) ?? false;
		case 'project-bin/replace-media':
			return command.templates?.some(hasV2RetimeMap) ?? false;
		case 'clipboard/paste':
			return command.clipboard.tracks.some((track) => track.clips.some(hasV2RetimeMap));
		default:
			return false;
	}
}

function hasV2RetimeMap(value: unknown): boolean {
	if (!isNonArrayObject(value)) return false;
	const descriptor = Object.getOwnPropertyDescriptor(value, 'retimeMap');
	if (!isDataPropertyDescriptor(descriptor)) return false;
	const retimeMap = descriptor.value;
	if (!isNonArrayObject(retimeMap)) return false;
	const feature = Object.getOwnPropertyDescriptor(retimeMap, 'feature');
	const version = Object.getOwnPropertyDescriptor(retimeMap, 'version');
	return Object.hasOwn(feature ?? {}, 'value') && feature?.value === 'video-retime'
		&& Object.hasOwn(version ?? {}, 'value') && version?.value === 2;
}

function protectedClipSnapshot(context: SnapshotContext, entry: ClipEntry): SnapshotValue {
	const { clip, id, store } = entry;
	const sourceId = stableId(dataValue(clip, 'sourceId'), `clip ${id}.sourceId`);
	const groupId = optionalId(clip.groupId);
	const avLinkId = optionalId(clip.avLinkId);
	const binItemId = optionalId(clip.binItemId);
	return Object.freeze({
		id,
		store,
		clip: snapshotRecordWithout(clip, DERIVED_VIDEO_FIELDS),
		resolved: resolvedSnapshot(context.resolve(clip)),
		source: context.sources.get(sourceId) ?? Object.freeze({ missing: sourceId }),
		owner: store === 'timeline'
			? timelineOwnerSnapshot(context, id, clip)
			: Object.freeze({ binItemId, members: context.members('binItemId', binItemId) }),
		groupMembers: context.members('groupId', groupId),
		avLinkMembers: context.members('avLinkId', avLinkId),
	});
}

function timelineOwnerSnapshot(context: SnapshotContext, clipId: string, clip: DataRecord): SnapshotValue {
	const sequenceId = stableId(dataValue(clip, 'sequenceId'), `clip ${clipId}.sequenceId`);
	const sequence = context.sequence(sequenceId);
	return Object.freeze({
		trackIds: context.trackOwners(clipId),
		sequenceId,
		sequenceRate: sequence ? snapshotValue(dataValue(sequence, 'rate')) : Object.freeze({ missing: sequenceId }),
	});
}

function resolvedSnapshot(value: Readonly<DataRecord>): SnapshotValue {
	return Object.freeze({
		timelineStartFrame: snapshotValue(value.timelineStartFrame),
		durationFrames: snapshotValue(value.durationFrames),
		sourceStartFrame: snapshotValue(value.sourceStartFrame),
		sourceDurationFrames: snapshotValue(value.sourceDurationFrames),
		sequenceStartFrame: snapshotValue(value.sequenceStartFrame),
		sequenceFrameCount: snapshotValue(value.sequenceFrameCount),
		sourceInFrame: snapshotValue(value.sourceInFrame),
		sourceFrameCount: snapshotValue(value.sourceFrameCount),
	});
}

function createContext(project: DataRecord, raw: boolean): SnapshotContext {
	const entries = clipEntries(project);
	const retimed = new Map<string, ClipEntry>();
	const sources = new Map<string, SnapshotValue>();
	for (const entry of entries) if (isV2VideoRetime(entry.clip)) {
		retimed.set(entry.id, entry);
		sources.set(stableId(dataValue(entry.clip, 'sourceId'), `clip ${entry.id}.sourceId`), undefined);
	}
	if (sources.size) for (const source of records(project.sources, 'project.sources')) {
		const id = stableId(source.id, 'source ID');
		if (sources.has(id)) sources.set(id, snapshotRecordWithout(source, SOURCE_EXCLUSIONS));
	}
	const runtime = project as RuntimeClipProject;
	const timing = createRuntimeProjectionContext(runtime);
	const relations = new Map<Relationship, Map<string, string[]>>();
	let trackOwners: Map<string, string[]> | undefined;
	return Object.freeze({
		retimed,
		sources,
		sequence: timing.lookupSequence,
		resolve: (clip: DataRecord) => raw ? clip : resolveRuntimeClipProjection(runtime, clip, timing),
		trackOwners(clipId: string) {
			if (!trackOwners) {
				trackOwners = new Map();
				for (const track of records(project.tracks, 'project.tracks')) {
					for (const id of new Set(stringArray(track.clipIds))) {
						if (retimed.has(id)) addMember(trackOwners, id, stableId(track.id, 'track ID'));
					}
				}
			}
			return orderedMembers(trackOwners, clipId);
		},
		members(field: Relationship, id: string | null) {
			if (id === null) return EMPTY_MEMBERS;
			let relation = relations.get(field);
			if (!relation) {
				relation = new Map();
				relations.set(field, relation);
				for (const entry of entries) {
					const key = optionalId(entry.clip[field]);
					if (key === null) continue;
					if (field !== 'binItemId') addMember(relation, key, entryKey(entry.store, entry.id));
					else if (entry.store === 'project-bin') addMember(relation, key, entry.id);
				}
			}
			return orderedMembers(relation, id);
		},
	});
}

const SOURCE_EXCLUSIONS = new Set(['frameCount']);

function addMember(index: Map<string, string[]>, id: string, member: string): void {
	const members = index.get(id);
	if (members) members.push(member);
	else index.set(id, [member]);
}

function orderedMembers(index: ReadonlyMap<string, string[]>, id: string): readonly string[] {
	const members = index.get(id);
	return !members ? EMPTY_MEMBERS : Object.isFrozen(members) ? members : Object.freeze(members.sort());
}

function clipEntries(project: DataRecord): readonly ClipEntry[] {
	const bin = record(project.projectBin, 'project.projectBin');
	const entries: ClipEntry[] = [];
	const seen = new Set<string>();
	for (const [store, values] of [
		['timeline', records(project.clips, 'project.clips')],
		['project-bin', records(bin.clips, 'projectBin.clips')],
	] as const) for (const clip of values) {
		const id = stableId(clip.id, store === 'timeline' ? 'clip ID' : 'Project Bin clip ID');
		if (seen.has(id)) throw new RangeError(`Duplicate media clip ID: ${id}.`);
		seen.add(id);
		entries.push(Object.freeze({ id, store, clip }));
	}
	return Object.freeze(entries);
}

function isV2VideoRetime(clip: DataRecord): boolean {
	if (dataValue(clip, 'kind') !== 'video') return false;
	const value = dataValue(clip, 'retimeMap');
	if (!isNonArrayObject(value)) return false;
	const candidate = value as DataRecord;
	return dataValue(candidate, 'feature') === 'video-retime' && dataValue(candidate, 'version') === 2;
}

function protectedCommandSubject(
	command: CurrentAudioEditorMutationCommandV2,
	clips: ReadonlyMap<string, RetimeBaseline>,
	sources: ReadonlyMap<string, SnapshotValue>,
): string | null {
	const protectedClip = (id: unknown): string | null => typeof id === 'string' && clips.has(id) ? id : null;
	const protectedClips = (ids: readonly string[] | undefined): string | null => (
		ids?.find((id) => clips.has(id)) ?? null
	);
	switch (command.type) {
		case 'source/remove':
		case 'source/update':
		case 'source/reprobe':
		case 'source/rewrite-media':
		case 'source/process-audio':
			return sources.has(command.sourceId) ? command.sourceId : null;
		case 'project-bin/move-from-timeline':
		case 'clip/remove-many':
		case 'clip/group':
		case 'clip/ungroup':
		case 'clip/join':
			return protectedClips(command.clipIds);
		case 'project-bin/place':
			return protectedClip(command.binClipId);
		case 'project-bin/update':
		case 'project-bin/remove':
		case 'project-bin/remove-from-project':
		case 'project-bin/replace-media':
		case 'clip/remove':
		case 'clip/update':
		case 'clip/replace-source':
		case 'clip/regenerate-tts':
		case 'clip/move':
		case 'clip/overwrite':
		case 'clip/trim':
		case 'clip/split':
		case 'clip/unlink-av':
		case 'video-effect/add':
		case 'video-effect/update':
		case 'video-effect/remove':
		case 'video-effect/reorder':
			return protectedClip(command.clipId);
		case 'clip/link-av':
			return protectedClip(command.videoClipId) ?? protectedClip(command.audioClipId);
		case 'clip/transform-many':
			return protectedClips(command.transforms.map(({ clipId }) => clipId));
		case 'clip/render-replace-many':
			return protectedClips(command.entries.map(({ clipId }) => clipId));
		default:
			return null;
	}
}

const { snapshotValue, snapshotRecord: snapshotRecordWithout, sameSnapshot } =
	createRecursiveBinarySnapshotAuthority(dataValue);

function dataValue(value: DataRecord, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!isDataPropertyDescriptor(descriptor)) {
		throw new TypeError(`Video-retime preservation requires ${key} to be an own data property.`);
	}
	return descriptor.value;
}

function record(value: unknown, name: string): DataRecord {
	if (!isNonArrayObject(value)) throw new TypeError(`${name} must be an object.`);
	return value as DataRecord;
}

function records(value: unknown, name: string): DataRecord[] {
	if (!Array.isArray(value)) throw new TypeError(`${name} must be an array.`);
	return value.map((candidate, index) => record(candidate, `${name}[${index}]`));
}

function stringArray(value: unknown): string[] {
	if (!Array.isArray(value) || value.some((candidate) => typeof candidate !== 'string')) return [];
	return value as string[];
}

function stableId(value: unknown, name: string): string {
	if (!isNonEmptyString(value)) throw new TypeError(`${name} must be a non-empty string.`);
	return value;
}

function optionalId(value: unknown): string | null {
	return isNonEmptyString(value) ? value : null;
}

function entryKey(store: ClipStore, id: string): string {
	return `${store}:${id}`;
}

function refuse(clipId: string): never {
	throw new RangeError(`Video retime state for ${clipId} is protected while retime authoring is unavailable.`);
}

function refuseSet(): never {
	throw new RangeError('Video retime state is protected while retime authoring is unavailable.');
}
