/* SPDX-License-Identifier: AGPL-3.0-only */

import { requirePositiveSafeInteger } from '../foundation/safe-integer-range.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';
import { isDataPropertyDescriptor } from '../foundation/data-property-descriptor.ts';
import { isNonEmptyString } from '../foundation/scalar-admission.ts';

/** Shared inert-record operations for project-feature playback projections. */
export type RecordValue = Readonly<Record<string, unknown>>;

export function positiveSafeInteger(value: unknown, name: string): number {
	return requirePositiveSafeInteger(value, name);
}

export function canonicalString(value: unknown, name: string): string {
	if (!isNonEmptyString(value) || value !== value.trim()) {
		throw new TypeError(`${name} must be a non-empty canonical string.`);
	}
	return value;
}

export function arrayValue(value: unknown, name: string): readonly unknown[] {
	if (!Array.isArray(value)) throw new TypeError(`${name} must be an array.`);
	return value;
}

export function isRecord(value: unknown): value is RecordValue {
	return isNonArrayObject(value);
}

export function recordValue(value: unknown, name: string): RecordValue {
	if (!isRecord(value)) throw new TypeError(`${name} must be an object.`);
	return value;
}

export function dataProperty(value: RecordValue, key: string, name: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!isDataPropertyDescriptor(descriptor)) {
		throw new TypeError(`${name}.${key} must be an own data property.`);
	}
	return descriptor.value;
}

export function optionalDataProperty(
	value: RecordValue,
	key: string,
	name: string,
	expectation: 'a data property' | 'an own data property' = 'a data property',
): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!descriptor) return undefined;
	if (!Object.hasOwn(descriptor, 'value')) {
		throw new TypeError(`${name}.${key} must be ${expectation}.`);
	}
	return descriptor.value;
}

export function replaceDataProperties(
	value: RecordValue,
	replacements: Readonly<Record<string, unknown>>,
): RecordValue {
	const descriptors = Object.getOwnPropertyDescriptors(value);
	for (const [key, replacement] of Object.entries(replacements)) {
		descriptors[key] = { configurable: true, enumerable: true, writable: true, value: replacement };
	}
	return Object.freeze(Object.create(
		Object.getPrototypeOf(value) as object | null,
		descriptors,
	) as RecordValue);
}
