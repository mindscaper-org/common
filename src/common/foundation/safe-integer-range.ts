/* SPDX-License-Identifier: AGPL-3.0-only */

export function isSafeIntegerInRange(
	value: unknown,
	minimum = Number.MIN_SAFE_INTEGER,
	maximum = Number.MAX_SAFE_INTEGER,
): boolean {
	return Number.isSafeInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
}

export function requireSafeInteger(value: unknown, name: string): number {
	if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer.`);
	return Number(value);
}

export function requirePositiveSafeInteger(value: unknown, name: string): number {
	if (!isSafeIntegerInRange(value, 1)) throw new RangeError(`${name} must be a positive safe integer.`);
	return Number(value);
}

export function requireNonNegativeSafeInteger(value: unknown, name: string, rejectNegativeZero = false): number {
	if (!isSafeIntegerInRange(value, 0) || (rejectNegativeZero && Object.is(value, -0))) {
		throw new RangeError(`${name} must be a non-negative safe integer.`);
	}
	return Number(value);
}
