/* SPDX-License-Identifier: AGPL-3.0-only */

export function restoreTestProperty(
	target: object,
	property: PropertyKey,
	original: PropertyDescriptor | undefined,
): void {
	if (original) Object.defineProperty(target, property, original);
	else Reflect.deleteProperty(target, property);
}

export function captureTestProperty(target: object, property: PropertyKey): () => void {
	const original = Object.getOwnPropertyDescriptor(target, property);
	return () => restoreTestProperty(target, property, original);
}
