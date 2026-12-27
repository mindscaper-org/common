/* SPDX-License-Identifier: AGPL-3.0-only */

import type { LinkedOriginalBinding, LinkedOriginalKind } from './linked-original-binding.ts';
import {
	visitBoundedLinkedOriginalBindings,
	type LinkedOriginalBindingEnumerationErrors,
} from './linked-original-repository-inventory.ts';
export type { LinkedOriginalBindingEnumerationErrors } from './linked-original-repository-inventory.ts';

export interface LinkedOriginalBindingInventoryRow {
	readonly key: string;
	readonly binding: LinkedOriginalBinding;
}

/** Parse the exact non-empty subset of linked-original media kinds managed by a facade. */
export function linkedOriginalManagedKinds(
	value: unknown = ['audio', 'video'],
): ReadonlySet<LinkedOriginalKind> {
	if (!Array.isArray(value) || value.length < 1 || value.length > 2) {
		throw new TypeError('Linked original managed kinds must be a non-empty array.');
	}
	const kinds = new Set<LinkedOriginalKind>();
	for (const kind of value) {
		if (kind !== 'audio' && kind !== 'video') {
			throw new TypeError('Linked original managed kind must be audio or video.');
		}
		if (kinds.has(kind)) throw new Error('Linked original managed kinds contain a duplicate.');
		kinds.add(kind);
	}
	return kinds;
}

/** Enumerate and validate one complete bounded durable binding inventory. */
export async function readBoundedLinkedOriginalBindingRows(
	store: IDBObjectStore,
	maximumRecords: number,
	errors: LinkedOriginalBindingEnumerationErrors,
	onBinding?: (key: string, binding: LinkedOriginalBinding) => void,
): Promise<readonly LinkedOriginalBindingInventoryRow[]> {
	const rows: LinkedOriginalBindingInventoryRow[] = [];
	await visitBoundedLinkedOriginalBindings(store, maximumRecords, errors, (key, binding) => {
		onBinding?.(key, binding);
		rows.push(Object.freeze({ key, binding }));
	});
	return Object.freeze(rows);
}
