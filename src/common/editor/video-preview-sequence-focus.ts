/* SPDX-License-Identifier: AGPL-3.0-only */

import { FRAMESCAPER_PROJECT_SCHEMA_FAMILY, isCurrentProjectSchemaIdentity } from './project-schema-identity.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';

type Data = Readonly<Record<string, unknown>>;

/** Focus belongs to an actually selected clip. */
export function focusedVideoPreviewSequenceId(project: unknown, preferredClipId: unknown): string | null {
	if (!isCurrentProjectSchemaIdentity(project, FRAMESCAPER_PROJECT_SCHEMA_FAMILY) || !isRecord(project)) return null;
	const selectedIds = isRecord(project.selection) ? project.selection.clipIds : null;
	if (!Array.isArray(selectedIds)) return null;
	const ids = selectedIds.filter((id): id is string => typeof id === 'string');
	if (typeof preferredClipId === 'string' && ids.includes(preferredClipId)) {
		ids.splice(ids.indexOf(preferredClipId), 1);
		ids.unshift(preferredClipId);
	}
	const clips = Array.isArray(project.clips) ? project.clips.filter(isRecord) : [];
	const sequences = Array.isArray(project.sequences) ? project.sequences.filter(isRecord) : [];
	for (const id of ids) {
		const sequenceId = clips.find(clip => clip.id === id)?.sequenceId;
		if (typeof sequenceId === 'string' && sequences.some(sequence => sequence.id === sequenceId)) return sequenceId;
	}
	return null;
}

export function canonicalProjectForVideoPreviewSequence<Project extends Data>(project: Project, sequenceId: string | null): Project {
	return sequenceId === null || project.primarySequenceId === sequenceId
		? project : Object.freeze({ ...project, primarySequenceId: sequenceId });
}

function isRecord(value: unknown): value is Data {
	return isNonArrayObject(value);
}
