/* SPDX-License-Identifier: AGPL-3.0-only */

/** Compare the ordinary JSON output of each value in serialization order. */
export function sameJsonRepresentation(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}
