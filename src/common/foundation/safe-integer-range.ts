/* SPDX-License-Identifier: AGPL-3.0-only */

export function isSafeIntegerInRange(
	value: unknown,
	minimum = Number.MIN_SAFE_INTEGER,
	maximum = Number.MAX_SAFE_INTEGER,
): boolean {
	return Number.isSafeInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
}
