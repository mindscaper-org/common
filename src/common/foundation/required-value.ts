/* SPDX-License-Identifier: AGPL-3.0-only */

import { isRecordValue } from './non-array-object.ts';
import { isNonEmptyString } from './scalar-admission.ts';

export function requireRecordValue(value: unknown, name: string) {
	if (!isRecordValue(value)) throw new TypeError(`${name} must be an object.`);
	return value;
}

export function requireArray(value: unknown, name: string): unknown[] {
	if (!Array.isArray(value)) throw new TypeError(`${name} must be an array.`);
	return value;
}

export function requireRecordArray(value: unknown, name: string) {
	return requireArray(value, name).map((item, index) => requireRecordValue(item, `${name}[${String(index)}]`));
}

export function requireBoolean(value: unknown, name: string) {
	if (typeof value !== 'boolean') throw new TypeError(`${name} must be a boolean.`);
	return value;
}

export function requireNonEmptyString(value: unknown, name: string): string {
	if (!isNonEmptyString(value)) throw new TypeError(`${name} must be a non-empty string.`);
	return value;
}
