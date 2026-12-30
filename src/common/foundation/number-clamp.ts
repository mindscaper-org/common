/* SPDX-License-Identifier: AGPL-3.0-only */

export function clamp(value: number, minimum: number, maximum: number): number {
	return Math.max(minimum, Math.min(maximum, value));
}

/** Return the maximum when the bounds are reversed. */
export function clampUpperFirst(value: number, minimum: number, maximum: number): number {
	return Math.min(maximum, Math.max(minimum, value));
}
