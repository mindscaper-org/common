/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ProjectDocumentBody, ProjectDocumentLegacyMixer } from './project-document-body-types.ts';
import { validateFolderBusesV13 } from './folder-bus-v13.ts';
import { validateProjectAudioWarpRuntimeAuthority } from './project-audio-warp-validation.ts';
import {
	validateProjectHierarchyDocument, validateProjectHierarchyDocumentForFrameV2,
	type ProjectHierarchyDocumentValidationOptions,
} from './project-hierarchy-document-validation.ts';
import { AUDIO_EDITOR_PROJECT_V17_SCHEMA_VERSION } from './project-schema-version.ts';
import { validateProjectTrackLocks } from './project-track-lock-validation.ts';
import { validateVideoSourceCharacteristicsV14 } from './source-characteristics-v14.ts';
import {
	admitCanonicalTakeCompDocumentGroupsV17,
	type TakeCompDocumentGroup,
} from './take-comp-document-v17.ts';
import { isEnumerableDataPropertyDescriptor } from '../foundation/data-property-descriptor.ts';

export { AUDIO_EDITOR_PROJECT_V17_SCHEMA_VERSION } from './project-schema-version.ts';

export type AudioEditorProjectV17ValidationOptions = ProjectHierarchyDocumentValidationOptions;

export interface AudioEditorProjectV17 extends ProjectDocumentBody {
	readonly schemaVersion: 17;
	readonly mixer: ProjectDocumentLegacyMixer;
	readonly takeGroups: readonly TakeCompDocumentGroup[];
}

/** Validate the exact V17 persistence document and every inherited revision layer. */
export function validateAudioEditorProjectV17(
	project: unknown,
	options: AudioEditorProjectV17ValidationOptions = {},
): project is AudioEditorProjectV17 {
	validateFoundation(project, options, false);
	return true;
}
/** A named transient Frame owner; public V17 admission stays strictly V1. */
export function validateFrameResourceProjectFoundationV2(project: unknown,
	options: AudioEditorProjectV17ValidationOptions = {}): project is AudioEditorProjectV17 {
	validateFoundation(project, options, true);
	return true;
}

/** Reuse the canonical take groups from full V17 admission. */
export function admitAudioEditorProjectV17TakeGroups(project: unknown): readonly TakeCompDocumentGroup[] {
	return validateFoundation(project, {}, false);
}

function validateFoundation(
	project: unknown, options: AudioEditorProjectV17ValidationOptions, resourceV2: boolean,
): readonly TakeCompDocumentGroup[] {
	const candidate = validateV17ProjectBody(project, options, resourceV2);
	return admitCanonicalTakeCompDocumentGroupsV17(dataValue(candidate, 'takeGroups', 'project'), candidate);
}

/** Body checks also used by the factory after it has normalized the draft's take graph. */
export function validateV17ProjectBody(
	project: unknown, options: AudioEditorProjectV17ValidationOptions, resourceV2: boolean,
): Record<string, unknown> {
	(resourceV2 ? validateProjectHierarchyDocumentForFrameV2 : validateProjectHierarchyDocument)(
		project,
		AUDIO_EDITOR_PROJECT_V17_SCHEMA_VERSION,
		options,
	);
	const candidate = project as Record<string, unknown>;
	validateFolderBusesV13(candidate);
	validateVideoSourceCharacteristicsV14(candidate);
	validateProjectTrackLocks(candidate);
	validateProjectAudioWarpRuntimeAuthority(candidate);
	return candidate;
}

/** Current-schema native warp state must be consumable by the exact runtime. */
export function validateAudioWarpRuntimeAuthorityV17(project: Record<string, unknown>): void {
	validateProjectAudioWarpRuntimeAuthority(project);
}

function dataValue(value: Record<string, unknown>, key: string, name: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!isEnumerableDataPropertyDescriptor(descriptor)) {
		throw new TypeError(`${name}.${key} must be an own enumerable data property.`);
	}
	return descriptor.value;
}
