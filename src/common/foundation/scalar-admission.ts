/* SPDX-License-Identifier: AGPL-3.0-only */

declare const finiteNumber: unique symbol;
declare const nonEmptyString: unique symbol;
declare const nonBlankString: unique symbol;

// A rejected value can still have the same primitive type.
type FiniteNumber = number & { readonly [finiteNumber]: true };
type NonEmptyString = string & { readonly [nonEmptyString]: true };
type NonBlankString = NonEmptyString & { readonly [nonBlankString]: true };

export function isFiniteNumber(value: unknown): value is FiniteNumber {
	return typeof value === 'number' && Number.isFinite(value);
}

export function isNonEmptyString(value: unknown): value is NonEmptyString {
	return typeof value === 'string' && value.length > 0;
}

export function isNonBlankString(value: unknown): value is NonBlankString {
	return typeof value === 'string' && Boolean(value.trim());
}

export function finiteNumberOr<F>(value: unknown, fallback: F): number | F {
	return isFiniteNumber(value) ? value : fallback;
}

export function stringOr<F>(value: unknown, fallback: F): string | F {
	return typeof value === 'string' ? value : fallback;
}

export function trimmedStringOr<F>(value: unknown, fallback: F): string | F {
	return typeof value === 'string' ? value.trim() : fallback;
}

export function booleanOr<F>(value: unknown, fallback: F): boolean | F {
	return typeof value === 'boolean' ? value : fallback;
}
