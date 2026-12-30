/* SPDX-License-Identifier: AGPL-3.0-only */

import { exportSequenceProject } from '../../export-sequence-project.ts';
import { FRAMESCAPER_PROJECT_SCHEMA_FAMILY, isCurrentProjectSchemaIdentity } from '../../project-schema-identity.ts';
import { brandRuntimeProjectProjection, isRuntimeProjectProjection } from '../../runtime-clip-projection.ts';
import { inheritTrackFolderMediaStateProjectionV12 } from '../../track-folder-media-runtime.ts';
import { canonicalProjectForVideoPreviewSequence } from '../../video-preview-sequence-focus.ts';
import { isNonArrayObject } from '../../../foundation/non-array-object.ts';
export { focusedVideoPreviewSequenceId } from '../../video-preview-sequence-focus.ts';

type Data = Readonly<Record<string, unknown>>;

/** Keep the authored graph complete while scoping only its native playback view. */
export function focusVideoPreviewProjects<Canonical, Preview>(
	canonicalProject: Canonical,
	project: Preview,
	sequenceId: string | null,
): Readonly<{ canonicalProject: Canonical; project: Preview }> {
	const canonical = record(canonicalProject), preview = record(project);
	if (sequenceId === null || !canonical || !preview
		|| !isCurrentProjectSchemaIdentity(canonical, FRAMESCAPER_PROJECT_SCHEMA_FAMILY)
		|| !records(canonical.sequences).some(sequence => sequence.id === sequenceId)) {
		return { canonicalProject, project };
	}
	const focusedCanonical = canonicalProjectForVideoPreviewSequence(canonical, sequenceId) as Canonical;
	const scoped = exportSequenceProject({ ...preview, primarySequenceId: sequenceId }, sequenceId);
	const focusedPreview = inheritTrackFolderMediaStateProjectionV12(preview, scoped);
	if (isRuntimeProjectProjection(preview)) brandRuntimeProjectProjection(focusedPreview);
	return { canonicalProject: focusedCanonical, project: focusedPreview as Preview };
}

function record(value: unknown): Data | null {
	return isNonArrayObject(value) ? value as Data : null;
}

function records(value: unknown): readonly Data[] {
	return Array.isArray(value) ? value.flatMap(item => { const entry = record(item); return entry ? [entry] : []; }) : [];
}
