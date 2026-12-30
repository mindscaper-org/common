/* SPDX-License-Identifier: AGPL-3.0-only */

/** Check object shape without reading properties or constraining the prototype. */
export function isNonArrayObject(value: unknown): value is object {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Treat non-array objects as records with unvalidated property values. */
export function isRecordValue(value: unknown): value is Record<string, unknown> {
	return isNonArrayObject(value);
}

export function nonArrayRecordOrNull(value: unknown): Record<string, unknown> | null {
	return isRecordValue(value) ? value : null;
}
