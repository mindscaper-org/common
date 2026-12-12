/* SPDX-License-Identifier: AGPL-3.0-only */

import { normalizeSourceProvenance } from '../../../source-provenance.ts';
import { linkedImportErrorAfterRelease } from './linked-media/linked-import-locator-release.ts';
import {
	freezeProjectImportOptions,
	isNormalizedProjectImportOptions,
	linkedOriginalLocatorReferencesFromImportOptions,
	normalizeLinkedOriginalImportLocator,
	normalizeProjectImportOptions,
	optionRecord,
	type LinkedOriginalImportLocatorReference,
	type NormalizedProjectImportOptions,
} from './project-import-options.ts';

/** Validate import-only attribution after the user has committed to importing. */
export async function normalizeProjectImportOptionsForUse(
	value: unknown,
	timelineFramesFinite: string,
	releaseLocator: (reference: LinkedOriginalImportLocatorReference) => PromiseLike<unknown> | unknown,
): Promise<Readonly<NormalizedProjectImportOptions>> {
	const locatorReferences = linkedOriginalLocatorReferencesFromImportOptions(value);
	try {
		const normalized = isNormalizedProjectImportOptions(value)
			? value
			: normalizeProjectImportOptions(value, timelineFramesFinite);
		if (isNormalizedProjectImportOptions(value)) {
			normalizeLinkedOriginalImportLocator(optionRecord(value));
		}
		if (normalized.sourceProvenance == null) return normalized;
		return freezeProjectImportOptions({
			...normalized,
			sourceProvenance: normalizeSourceProvenance(
				normalized.sourceProvenance,
				'import source provenance',
			),
		}, Boolean(normalized.timelineStartExplicit));
	} catch (error) {
		throw await linkedImportErrorAfterRelease(error, locatorReferences, releaseLocator,
			'Import option validation and linked-original locator cleanup both failed.');
	}
}
