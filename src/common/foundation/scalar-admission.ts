/* SPDX-License-Identifier: AGPL-3.0-only */

declare const finiteNumber: unique symbol;
declare const nonEmptyString: unique symbol;

// A rejected value can still have the same primitive type.
type FiniteNumber = number & { readonly [finiteNumber]: true };
type NonEmptyString = string & { readonly [nonEmptyString]: true };

export function isFiniteNumber(value: unknown): value is FiniteNumber {
	return typeof value === 'number' && Number.isFinite(value);
}

export function isNonEmptyString(value: unknown): value is NonEmptyString {
	return typeof value === 'string' && value.length > 0;
}
