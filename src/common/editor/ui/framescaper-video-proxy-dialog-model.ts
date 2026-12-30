/* SPDX-License-Identifier: AGPL-3.0-only */

import { isFramescaperVideoProxyProjectSchema } from '../project-schema-version.ts';
import { isNonArrayObject } from '../../foundation/non-array-object.ts';

export interface FramescaperVideoProxyDialogModelInput {
	readonly project: unknown;
	readonly selectedClipId: string | null;
	readonly missingSourceIds: readonly string[];
	readonly editingBlocked: boolean;
	readonly readOnly: boolean;
}

export interface FramescaperVideoProxyDialogSource {
	readonly id: string;
	readonly name: string;
	readonly attachmentPresent: boolean;
	readonly originalAuthorityKind: 'owned' | 'linked' | null;
	readonly originalAvailable: boolean;
	readonly projectBinClipId: string | null;
}

export interface FramescaperVideoProxyDialogModel {
	readonly supported: boolean;
	readonly sources: readonly Readonly<FramescaperVideoProxyDialogSource>[];
	readonly selectedSourceId: string | null;
	readonly mutationsDisabled: boolean;
}

type DataRecord = Readonly<Record<string, unknown>>;

export function createFramescaperVideoProxyDialogModel(
	input: FramescaperVideoProxyDialogModelInput,
): Readonly<FramescaperVideoProxyDialogModel> {
	const project = record(input.project);
	if (!project || !isFramescaperVideoProxyProjectSchema(project)) {
		return unsupported();
	}
	const sources = records(project.sources).filter((source) => (
		source.kind === 'video' && typeof source.id === 'string'
		&& Object.hasOwn(source, 'proxyAttachment')
	));
	const missing = new Set(input.missingSourceIds.filter((value) => typeof value === 'string'));
	const binClips = records(record(project.projectBin)?.clips);
	const binClipBySourceId = new Map<string, string | null>();
	for (const clip of binClips) {
		const { kind, id, sourceId } = clip;
		if (kind !== 'video' || typeof id !== 'string' || typeof sourceId !== 'string') continue;
		binClipBySourceId.set(sourceId, binClipBySourceId.has(sourceId) ? null : id);
	}
	const modelSources = sources.map((source): Readonly<FramescaperVideoProxyDialogSource> => {
		const attachment = record(source.proxyAttachment);
		return Object.freeze({
			id: String(source.id),
			name: typeof source.name === 'string' && source.name ? source.name : String(source.id),
			attachmentPresent: source.proxyAttachment !== null,
			originalAuthorityKind: attachment?.originalAuthorityKind === 'owned'
				|| attachment?.originalAuthorityKind === 'linked'
				? attachment.originalAuthorityKind : null,
			originalAvailable: !missing.has(String(source.id)),
			projectBinClipId: binClipBySourceId.get(String(source.id)) ?? null,
		});
	});
	const selectedClip = records(project.clips).find((clip) => clip.id === input.selectedClipId)
		?? binClips.find((clip) => clip.id === input.selectedClipId);
	const selectedSourceId = typeof selectedClip?.sourceId === 'string'
		&& modelSources.some(({ id }) => id === selectedClip.sourceId)
		? selectedClip.sourceId
		: modelSources[0]?.id ?? null;
	return Object.freeze({
		supported: true,
		sources: Object.freeze(modelSources),
		selectedSourceId,
		mutationsDisabled: input.editingBlocked || input.readOnly,
	});
}

/** Review follows the selected original and its exact Project Bin occurrence through unrelated edits. */
export function framescaperVideoProxyRelinkTargetMatches(
	previous: unknown, current: unknown, sourceId: string, clipId: string,
): boolean {
	if (previous === current) return true;
	const before = record(previous);
	const after = record(current);
	if (!before || !after || before.id !== after.id || !isFramescaperVideoProxyProjectSchema(after)) return false;
	const selected = records(before.sources).find(source => source.id === sourceId);
	const latest = records(after.sources).find(source => source.id === sourceId);
	if (selected?.kind !== 'video' || latest?.kind !== 'video' || !Object.hasOwn(latest, 'proxyAttachment')
		|| selected.storageKey !== latest.storageKey || selected.contentSha256 !== latest.contentSha256) return false;
	const clips = records(record(after.projectBin)?.clips).filter(clip => clip.kind === 'video' && clip.sourceId === sourceId);
	return clips.length === 1 && clips[0]?.id === clipId;
}

function unsupported(): Readonly<FramescaperVideoProxyDialogModel> {
	return Object.freeze({
		supported: false,
		sources: Object.freeze([]),
		selectedSourceId: null,
		mutationsDisabled: true,
	});
}

function record(value: unknown): DataRecord | null {
	if (!isNonArrayObject(value)) return null;
	return value as DataRecord;
}

function records(value: unknown): readonly DataRecord[] {
	return Array.isArray(value) ? value.map(record).filter((item): item is DataRecord => item !== null) : [];
}
