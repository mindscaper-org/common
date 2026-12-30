/* SPDX-License-Identifier: AGPL-3.0-only */

import { isNonArrayObject } from '../../foundation/non-array-object.ts';
import { isEnumerableDataPropertyDescriptor } from '../../foundation/data-property-descriptor.ts';

export const TAKE_COMP_MAXIMUM_ID_CHARACTERS = 160;
export const TAKE_COMP_MAXIMUM_ENTITIES = 4_096;

export type TakeCompDataRecord = Readonly<Record<string, unknown>>;

export function stableId(value: unknown, name: string): string {
	if (typeof value !== 'string' || !value.length || value !== value.trim()
		// eslint-disable-next-line no-control-regex -- Take IDs reject ASCII control characters.
		|| value !== value.normalize('NFC') || /[\u0000-\u001f\u007f]/u.test(value)) {
		throw new TypeError(`${name} must be a canonical non-empty string.`);
	}
	if (value.length > TAKE_COMP_MAXIMUM_ID_CHARACTERS) {
		throw new RangeError(`${name} cannot exceed ${TAKE_COMP_MAXIMUM_ID_CHARACTERS} characters.`);
	}
	return value;
}

export function closedRecord(
	value: unknown,
	name: string,
	requiredKeys: readonly string[],
	optionalKeys: readonly string[] = [],
): TakeCompDataRecord {
	if (!isNonArrayObject(value)) {
		throw new TypeError(`${name} must be a closed data record.`);
	}
	const prototype: unknown = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError(`${name} must be a closed data record.`);
	}
	const keys = Reflect.ownKeys(value);
	const allowed = new Set([...requiredKeys, ...optionalKeys]);
	if (keys.some(key => typeof key !== 'string' || !allowed.has(key))
		|| requiredKeys.some(key => !keys.includes(key))) {
		throw new TypeError(`${name} has an invalid closed shape.`);
	}
	const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (typeof key !== 'string' || !isEnumerableDataPropertyDescriptor(descriptor)) {
			throw new TypeError(`${name}.${String(key)} must be an enumerable data property.`);
		}
		result[key] = descriptor.value;
	}
	return Object.freeze(result);
}

export function denseArray(value: unknown, name: string, mode: 'domain' | 'document' = 'domain'): readonly unknown[] {
	const invalidArray = `${name} must be a standard dense data array.`;
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
		throw new TypeError(invalidArray);
	}
	const length: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value;
	if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > TAKE_COMP_MAXIMUM_ENTITIES) {
		if (mode === 'document') throw new TypeError(invalidArray);
		throw new RangeError(`${name} must be an array with at most ${TAKE_COMP_MAXIMUM_ENTITIES} items.`);
	}
	if (Reflect.ownKeys(value).length !== length + 1) {
		throw new TypeError(mode === 'document' ? invalidArray : `${name} must be dense and carry no extra keys.`);
	}
	const result: unknown[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!isEnumerableDataPropertyDescriptor(descriptor)) {
			throw new TypeError(`${name} must contain only enumerable data items.`);
		}
		result.push(descriptor.value);
	}
	return Object.freeze(result);
}
