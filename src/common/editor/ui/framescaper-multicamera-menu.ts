/* SPDX-License-Identifier: AGPL-3.0-only */

import { compareCodeUnits } from '../code-unit-order.ts';
import { isCurrentProjectSchemaIdentity } from '../project-schema-identity.ts';
import { multicameraSampleRange, resolveMulticameraMemberRange, type MulticameraSampleRange } from '../video-multicamera-member-range.ts';
import { videoSourceTimingView, type VideoSourceTimingView } from '../video-source-timing-view.ts';
import { resolveVideoSourceTimingViews } from '../video-source-timing-views.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';
import { isObjectValue } from '../../foundation/object-value.ts';

type DataRecord = Readonly<Record<string, unknown>>;

interface MulticameraMember extends DataRecord {
	readonly id: string;
	readonly groupId: string;
	readonly sourceId: string;
	readonly syncOffsetSamples: number;
}

interface MulticameraGroup extends DataRecord {
	readonly id: string;
	readonly projectId: string;
	readonly sequenceId: string;
	readonly outputClipId: string;
	readonly activeMemberId: string;
	readonly members: readonly MulticameraMember[];
}

interface MulticameraOutputRange {
	readonly sampleRate: number;
	readonly groupSource: MulticameraSampleRange;
}

interface MulticameraPlayableSource {
	readonly sampleFrameCount: number;
	readonly timing: VideoSourceTimingView;
}

export type FramescaperMulticameraMenuCommand =
	| Readonly<{
		readonly type: 'multicamera/create';
		readonly projectId: string;
		readonly expectedProjectRevision: number;
		readonly group: MulticameraGroup;
	}>
	| Readonly<{
		readonly type: 'multicamera/update';
		readonly projectId: string;
		readonly expectedProjectRevision: number;
		readonly groupId: string;
		readonly expectedActiveMemberId: string;
		readonly group: MulticameraGroup;
	}>
	| Readonly<{
		readonly type: 'multicamera/remove';
		readonly projectId: string;
		readonly expectedProjectRevision: number;
		readonly groupId: string;
		readonly expectedActiveMemberId: string;
	}>
	| Readonly<{
		readonly type: 'multicamera/switch';
		readonly projectId: string;
		readonly expectedProjectRevision: number;
		readonly groupId: string;
		readonly expectedActiveMemberId: string;
		readonly memberId: string;
	}>;

export interface FramescaperMulticameraMenuCopy {
	readonly multicamera: string;
	readonly createMulticamera: string;
	readonly switchMulticamera: string;
	readonly nudgeMulticameraEarlier: string;
	readonly nudgeMulticameraLater: string;
	readonly removeMulticamera: string;
}

export interface FramescaperMulticameraMenuInput {
	readonly productId: string;
	readonly project: unknown;
	readonly editingBlocked: boolean;
	readonly copy: FramescaperMulticameraMenuCopy;
}

export interface FramescaperMulticameraMenuActions {
	execute(command: FramescaperMulticameraMenuCommand): unknown;
}

export interface FramescaperMulticameraMenuLeaf {
	readonly id: string;
	readonly label: string;
	readonly disabled: boolean;
	onClick(): unknown;
}

export interface FramescaperMulticameraMenu {
	readonly id: 'multicamera';
	readonly label: string;
	readonly disabled: boolean;
	readonly items: readonly Readonly<FramescaperMulticameraMenuLeaf>[];
}

/** Expose exact manual grouping and sample-sync edits through the existing Tracks menu. */
export function createFramescaperMulticameraMenuItems(
	input: FramescaperMulticameraMenuInput,
	actions: FramescaperMulticameraMenuActions,
): Readonly<FramescaperMulticameraMenu> | null {
	if (input.productId !== 'framescaper') return null;
	const project = record(input.project);
	const enabled = project !== null
		&& isCurrentProjectSchemaIdentity(project, 'framescaper')
		&& !input.editingBlocked;
	const selectedClip = enabled && project ? selectedVideoClip(project) : null;
	const groups = records(project?.multicameraGroups);
	const current = selectedClip
		? groups.find(({ outputClipId }) => outputClipId === selectedClip.id) ?? null
		: null;
	const create = enabled && project && selectedClip && !current
		? createCommand(project, selectedClip, groups) : null;
	const switchCommand = enabled && project && current ? nextMemberCommand(project, current) : null;
	const [earlier, later] = enabled && project && current && selectedClip
		? nudgeCommands(project, selectedClip, current) : [null, null] as const;
	const remove = enabled && project && current ? removeCommand(project, current) : null;
	const items = Object.freeze([
		leaf('multicamera-create', input.copy.createMulticamera, create, actions),
		leaf('multicamera-switch', input.copy.switchMulticamera, switchCommand, actions),
		leaf('multicamera-nudge-earlier', input.copy.nudgeMulticameraEarlier, earlier, actions),
		leaf('multicamera-nudge-later', input.copy.nudgeMulticameraLater, later, actions),
		leaf('multicamera-remove', input.copy.removeMulticamera, remove, actions),
	]);
	return Object.freeze({
		id: 'multicamera', label: input.copy.multicamera,
		disabled: items.every(({ disabled }) => disabled), items,
	});
}

function createCommand(
	project: DataRecord,
	clip: DataRecord,
	groups: readonly DataRecord[],
): FramescaperMulticameraMenuCommand | null {
	// The native group planner deliberately admits only un-retimed one-to-one outputs.
	if (clip.retimeMap != null || clip.sequenceFrameCount !== clip.sourceFrameCount) return null;
	const projectId = string(project.id);
	const revision = integer(project.revision, 0);
	const clipId = string(clip.id);
	const sequenceId = string(clip.sequenceId);
	const outputSourceId = string(clip.sourceId);
	if (!projectId || revision === null || !clipId || !sequenceId || !outputSourceId) return null;
	const outputRange = multicameraOutputRange(project, clip);
	if (outputRange === null) return null;
	const sources = records(project.sources)
		.filter(({ kind, id }) => kind === 'video' && string(id) !== null)
		.sort((left, right) => compareCodeUnits(String(left.id), String(right.id)));
	const outputSource = sources.find(({ id }) => id === outputSourceId);
	if (!outputSource || !fitsOutputRange(outputRange, playableSource(outputSource), 0)) return null;
	const orderedSources = [outputSource];
	for (const source of sources) {
		if (source === outputSource || !fitsOutputRange(outputRange, playableSource(source), 0)) continue;
		orderedSources.push(source);
		if (orderedSources.length === 64) break;
	}
	if (orderedSources.length < 2) return null;
	const existingIds = new Set(groups.map(({ id }) => id));
	let suffix = 1;
	let groupId = `multicamera-${clipId}-${suffix}`;
	while (existingIds.has(groupId)) { suffix += 1; groupId = `multicamera-${clipId}-${suffix}`; }
	const members = Object.freeze(orderedSources.map((source, index) => Object.freeze({
		id: `${groupId}-camera-${index + 1}`,
		groupId,
		sourceId: String(source.id),
		syncOffsetSamples: 0,
	})));
	const group = Object.freeze({
		id: groupId, projectId, sequenceId, outputClipId: clipId,
		activeMemberId: members[0]!.id, members,
	});
	return Object.freeze({
		type: 'multicamera/create', projectId, expectedProjectRevision: revision, group,
	});
}

function nextMemberCommand(project: DataRecord, group: DataRecord): FramescaperMulticameraMenuCommand | null {
	const fence = existingFence(project, group);
	if (!fence) return null;
	const members = membersInSwitchOrder(group, fence.groupId);
	const currentIndex = members.findIndex(({ id }) => id === fence.expectedActiveMemberId);
	if (members.length < 2 || currentIndex < 0) return null;
	const memberId = string(members[(currentIndex + 1) % members.length]?.id);
	return memberId ? Object.freeze({ type: 'multicamera/switch', ...fence, memberId }) : null;
}

function membersInSwitchOrder(group: DataRecord, groupId: string): readonly DataRecord[] {
	const members = records(group.members);
	const prefix = `${groupId}-camera-`;
	const numbered = members.map(member => {
		const id = string(member.id);
		const suffix = id?.startsWith(prefix) ? id.slice(prefix.length) : '';
		return { member, ordinal: /^[1-9][0-9]?$/u.test(suffix) ? Number(suffix) : 0 };
	});
	// Canonical storage sorts IDs. Only menu-created numbered members have a separate switch order.
	if (numbered.some(({ ordinal }) => ordinal < 1 || ordinal > 64)) return members;
	return numbered.sort((a, b) => a.ordinal - b.ordinal).map(({ member }) => member);
}

function nudgeCommands(project: DataRecord, clip: DataRecord, group: DataRecord): readonly [
	FramescaperMulticameraMenuCommand | null, FramescaperMulticameraMenuCommand | null,
] {
	const fence = existingFence(project, group);
	const outputRange = multicameraOutputRange(project, clip);
	if (!fence || !outputRange) return [null, null];
	const members = records(group.members);
	const active = members.find(({ id }) => id === fence.expectedActiveMemberId);
	const activeOffset = integer(active?.syncOffsetSamples, Number.MIN_SAFE_INTEGER);
	const source = records(project.sources).find(({ id, kind }) => kind === 'video' && id === active?.sourceId);
	const playable = source ? playableSource(source) : null;
	if (activeOffset === null || playable?.timing.kind !== 'cfr') return [null, null];
	const { num, den } = playable.timing.rate;
	const scaled = outputRange.sampleRate * den;
	// One conformed source frame must span a whole number of stored samples.
	if (!Number.isSafeInteger(scaled) || scaled % num !== 0) return [null, null];
	const step = scaled / num;
	const commandAt = (syncOffsetSamples: number): FramescaperMulticameraMenuCommand | null => {
		if (!Number.isSafeInteger(syncOffsetSamples) || !fitsOutputRange(outputRange, playable, syncOffsetSamples)) return null;
		const snapshotMembers = members.map(member => Object.freeze({
			...member,
			...(member === active && { syncOffsetSamples }),
		}));
		const replacement = Object.freeze({ ...group, members: Object.freeze(snapshotMembers) });
		return Object.freeze({ type: 'multicamera/update', ...fence, group: replacement as MulticameraGroup });
	};
	return [commandAt(activeOffset - step), commandAt(activeOffset + step)];
}

function multicameraOutputRange(project: DataRecord, clip: DataRecord): MulticameraOutputRange | null {
	const sampleRate = integer(project.sampleRate, 1);
	const sequence = records(project.sequences).find(({ id }) => id === clip.sequenceId);
	const rate = record(sequence?.rate);
	const num = integer(rate?.num, 1);
	const den = integer(rate?.den, 1);
	const sourceInFrame = integer(clip.sourceInFrame, 0);
	const sourceFrameCount = integer(clip.sourceFrameCount, 1);
	if (sampleRate === null || num === null || den === null || sourceInFrame === null || sourceFrameCount === null
		|| !Number.isSafeInteger(sourceInFrame + sourceFrameCount)) return null;
	return { sampleRate, groupSource: multicameraSampleRange(sourceInFrame, sourceFrameCount,
		sampleRate, { num, den }, 'multicamera group-source range') };
}

function playableSource(source: DataRecord): MulticameraPlayableSource | null {
	const id = string(source.id);
	const sampleFrameCount = integer(source.sampleFrameCount, 1);
	if (!id || sampleFrameCount === null) return null;
	try {
		const timing = resolveVideoSourceTimingViews({ sources: [source] });
		return timing.has(id) ? { sampleFrameCount, timing: videoSourceTimingView(timing, source) } : null;
	} catch {
		return null;
	}
}

function fitsOutputRange(output: MulticameraOutputRange, source: MulticameraPlayableSource | null, offset: number): boolean {
	return source !== null && resolveMulticameraMemberRange(output.groupSource, offset,
		source.sampleFrameCount, output.sampleRate, source.timing).kind === 'admitted';
}

function removeCommand(project: DataRecord, group: DataRecord): FramescaperMulticameraMenuCommand | null {
	const fence = existingFence(project, group);
	return fence ? Object.freeze({ type: 'multicamera/remove', ...fence }) : null;
}

function existingFence(project: DataRecord, group: DataRecord) {
	const projectId = string(project.id);
	const expectedProjectRevision = integer(project.revision, 0);
	const groupId = string(group.id);
	const expectedActiveMemberId = string(group.activeMemberId);
	return projectId && expectedProjectRevision !== null && groupId && expectedActiveMemberId
		? { projectId, expectedProjectRevision, groupId, expectedActiveMemberId }
		: null;
}

function selectedVideoClip(project: DataRecord): DataRecord | null {
	const selection = record(project.selection);
	const clipIds = Array.isArray(selection?.clipIds) ? selection.clipIds : [];
	const selectedId = clipIds.length === 1 ? string(clipIds[0]) : null;
	if (!selectedId) return null;
	return records(project.clips).find(({ id, kind }) => id === selectedId && kind === 'video') ?? null;
}

function leaf(
	id: string,
	label: string,
	command: FramescaperMulticameraMenuCommand | null,
	actions: FramescaperMulticameraMenuActions,
): Readonly<FramescaperMulticameraMenuLeaf> {
	return Object.freeze({
		id, label, disabled: command === null,
		onClick: () => command === null ? undefined : actions.execute(command),
	});
}

function string(value: unknown): string | null {
	return isNonEmptyString(value) ? value : null;
}

function integer(value: unknown, minimum: number): number | null {
	return Number.isSafeInteger(value) && Number(value) >= minimum ? Number(value) : null;
}

function record(value: unknown): DataRecord | null {
	return isObjectValue(value) && !Array.isArray(value) ? value as DataRecord : null;
}

function records(value: unknown): readonly DataRecord[] {
	return Array.isArray(value) ? value.map(record).filter((item): item is DataRecord => item !== null) : [];
}
