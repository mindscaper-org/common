/* SPDX-License-Identifier: AGPL-3.0-only */

import type { LinkedOriginalKind } from './linked-original-binding.ts';
import { linkedOriginalCanonicalIdentity } from './linked-original-schema.ts';
import { isNonArrayObject } from '../../foundation/non-array-object.ts';
import { isEnumerableDataPropertyDescriptor } from '../../foundation/data-property-descriptor.ts';

/** Read a closed source reference without invoking ordinary property access. */
export function readLinkedOriginalProjectSource<Result>(
	value: unknown,
	read: (kind: LinkedOriginalKind, sourceId: string) => Result,
): Result {
	if (!isNonArrayObject(value)) {
		throw new TypeError('A linked original project source reference is required.');
	}
	const keys = Reflect.ownKeys(value);
	if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('sourceId')) {
		throw new TypeError('A linked original project source reference contains an unsupported field.');
	}
	const kind = dataField(value, 'kind');
	if (kind !== 'audio' && kind !== 'video') {
		throw new TypeError('Linked original project source kind must be audio or video.');
	}
	return read(kind, linkedOriginalCanonicalIdentity(dataField(value, 'sourceId'), 'sourceId'));
}

/** Identity for ephemeral project roots. Durable bindings use their persisted storage key. */
export function linkedOriginalProjectSourceKey(kind: LinkedOriginalKind, sourceId: string): string {
	return `${kind}:${sourceId}`;
}

function dataField(value: object, field: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, field);
	if (!isEnumerableDataPropertyDescriptor(descriptor)) {
		throw new TypeError(`Linked original project source ${field} must be an enumerable data field.`);
	}
	return descriptor.value;
}
