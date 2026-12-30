/* SPDX-License-Identifier: AGPL-3.0-only */

import { reconcileProjectOwnedFeatureRequirements } from './project-owned-feature-requirements.ts';
import { AUDIO_EDITOR_PROJECT_V17_SCHEMA_VERSION } from './project-schema-version.ts';
import {
	createProjectFoundation, createProjectFoundationForFrameV2,
	type ProjectFoundationOptions,
} from './project-foundation-factory.ts';
import {
	createProjectRetimeFoundation,
	type ProjectRetimeFoundationOptions,
} from './project-retime-factory.ts';
import {
	createProjectStructureFoundation,
	type ProjectStructureFoundationOptions,
} from './project-structure-factory.ts';
import {
	validateAudioEditorProjectV17, validateV17ProjectBody,
	type AudioEditorProjectV17,
} from './project-v17-validation.ts';
import { createTakeCompDocumentGroupsV17 } from './take-comp-document-v17.ts';
import { validateLegacyProjectAudioAuthority } from './project-document-validation.ts';
import { validateFolderBusesV13 } from './folder-bus-v13.ts';
import {
	admitAudioEditorProjectValidationStructure,
	AUDIO_EDITOR_PROJECT_VALIDATION_HARD_LIMITS,
} from './project-validation-budget.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';

export { AUDIO_EDITOR_PROJECT_CURRENT_SCHEMA_VERSION } from './project-schema-version.ts';
export const AUDIO_EDITOR_PROJECT_SCHEMA_VERSION = AUDIO_EDITOR_PROJECT_V17_SCHEMA_VERSION;
export {
	AUDIO_EDITOR_PROJECT_V17_SCHEMA_VERSION,
	validateAudioEditorProjectV17,
	type AudioEditorProjectV17,
} from './project-v17-validation.ts';

export interface AudioEditorProjectV17Options
	extends ProjectFoundationOptions, ProjectStructureFoundationOptions, ProjectRetimeFoundationOptions {
	readonly takeGroups?: readonly unknown[];
}

/** Create the exact current document with canonical take/comp ownership. */
export function createAudioEditorProjectV17(
	options: AudioEditorProjectV17Options = {},
): AudioEditorProjectV17 {
	return createFoundation(options, false);
}
/** The current Frame constructor explicitly selects resource-capable leaves. */
export function createFrameResourceProjectFoundationV2(options: AudioEditorProjectV17Options = {}): AudioEditorProjectV17 {
	return createFoundation(options, true);
}
/**
 * Prepare the private editorial draft used by the Soundscaper constructor.
 * The product admits the complete document after replacing the legacy audio authorities.
 */
export function createSoundscaperEditorialDraft(options: AudioEditorProjectV17Options): Record<string, unknown> {
	const draft = createFoundationDraft(options, false);
	admitAudioEditorProjectValidationStructure(draft, AUDIO_EDITOR_PROJECT_VALIDATION_HARD_LIMITS);
	validateLegacyProjectAudioAuthority(draft);
	validateFolderBusesV13(draft);
	return draft;
}

function createFoundation(options: AudioEditorProjectV17Options, resourceV2: boolean): AudioEditorProjectV17 {
	const draft = createFoundationDraft(options, resourceV2);
	validateV17ProjectBody(draft, {}, resourceV2);
	return draft as unknown as AudioEditorProjectV17;
}

function createFoundationDraft(options: AudioEditorProjectV17Options, resourceV2: boolean): Record<string, unknown> {
	const { takeGroups: takeGroupInput = [], ...foundationOptions } = options;
	const foundation = createProjectRetimeFoundation(
		foundationOptions,
		(retimeOptions) => createProjectStructureFoundation(
			retimeOptions,
			resourceV2 ? createProjectFoundationForFrameV2 : createProjectFoundation,
		),
	);
	const draft: Record<string, unknown> = {
		...foundation,
		schemaVersion: AUDIO_EDITOR_PROJECT_V17_SCHEMA_VERSION,
		takeGroups: [],
	};
	draft.takeGroups = createTakeCompDocumentGroupsV17(takeGroupInput, draft);
	draft.featureRequirements = reconcileProjectOwnedFeatureRequirements(draft, foundation.featureRequirements);
	return draft;
}

export function cloneAudioEditorProjectV17(project: AudioEditorProjectV17): AudioEditorProjectV17 {
	validateAudioEditorProjectV17(project);
	return clone(project);
}

export function loadAudioEditorProjectV17(value: unknown): {
	project: AudioEditorProjectV17 | Record<string, unknown>;
	readOnly: boolean;
	reason: 'newer-schema' | null;
} {
	const candidate = dataRecord(value, 'saved project');
	const schemaVersion = candidate.schemaVersion;
	if (!Number.isSafeInteger(schemaVersion)) {
		throw new RangeError('Saved project schema version must be a safe integer.');
	}
	if (Number(schemaVersion) > AUDIO_EDITOR_PROJECT_V17_SCHEMA_VERSION) {
		return { project: clone(candidate), readOnly: true, reason: 'newer-schema' };
	}
	validateAudioEditorProjectV17(candidate);
	return { project: clone(candidate), readOnly: false, reason: null };
}

function dataRecord(value: unknown, name: string): Record<string, unknown> {
	if (!isNonArrayObject(value)) throw new TypeError(`${name} must be an object.`);
	return value as Record<string, unknown>;
}

function clone<Value>(value: Value): Value {
	if (value === undefined || value === null) return value;
	if (typeof structuredClone === 'function') return structuredClone(value);
	return JSON.parse(JSON.stringify(value)) as Value;
}
