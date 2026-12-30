/* SPDX-License-Identifier: AGPL-3.0-only */

/** Check object shape without reading properties or constraining the prototype. */
export function isNonArrayObject(value: unknown): value is object {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}
