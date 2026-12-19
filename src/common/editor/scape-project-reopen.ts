/* SPDX-License-Identifier: AGPL-3.0-only */

/** A library change between inspection and activation returns to the reopen decision. */
export class ScapeProjectReopenConflictError extends Error {
	readonly code = 'PROJECT_CHANGED';
	constructor() {
		super('The working project changed while reopening its saved file.');
		this.name = 'ScapeProjectReopenConflictError';
	}
}

/** Recognize archive-side conflicts across runtime boundaries. */
export function isScapeProjectReopenConflict(error: unknown): boolean {
	return error instanceof Error && error.name === 'ScapeProjectReopenConflictError'
		&& 'code' in error && error.code === 'PROJECT_CHANGED';
}
export function hasMatchingScapeProjectDigests(inspection: Readonly<{
	projectCanonicalSha256?: unknown;
	existingProjectCanonicalSha256?: unknown;
}>): boolean {
	return typeof inspection.projectCanonicalSha256 === 'string'
		&& /^[a-f0-9]{64}$/u.test(inspection.projectCanonicalSha256)
		&& inspection.projectCanonicalSha256 === inspection.existingProjectCanonicalSha256;
}
