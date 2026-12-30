/* SPDX-License-Identifier: AGPL-3.0-only */

declare const nonNullObject: unique symbol;

type FunctionValue = ((...args: never[]) => unknown) | (abstract new (...args: never[]) => unknown);

// An object-typed input can still be callable. Unknown inputs need no brand for narrowing.
type ObjectValue<T> = Exclude<T, FunctionValue> & object
	& (unknown extends T ? unknown : { readonly [nonNullObject]: true });

export function isObjectValue<T>(value: T): value is ObjectValue<T> {
	return value !== null && typeof value === 'object';
}
