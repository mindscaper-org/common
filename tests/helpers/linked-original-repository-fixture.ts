/* SPDX-License-Identifier: AGPL-3.0-only */

import { openDatabase } from '../../src/common/editor/storage/indexeddb-backend.ts';
import { LinkedOriginalRepository } from '../../src/common/editor/storage/linked-original-repository.ts';
import { LINKED_ORIGINAL_STORE_NAME } from '../../src/common/editor/storage/linked-original-schema.ts';
import { getMemoryDatabase } from '../../src/common/editor/storage/memory-backend.ts';
import { createInstrumentedIndexedDB } from './instrumented-indexeddb.js';

export const NOW = '2026-08-02T10:11:12.345Z';

export async function repositoryFixture(
	context: { after(callback: () => void): void } | undefined,
	label: string,
	backend: 'memory' | 'indexeddb',
	limits: Readonly<{
		maximumInventoryRecords?: number;
		maximumInventoryReferences?: number;
	}> = {},
) {
	const indexedDB = backend === 'indexeddb' ? createInstrumentedIndexedDB() : null;
	const databaseName = `linked-original-${label}-${Date.now()}-${Math.random()}`;
	const database = indexedDB
		? await openDatabase(indexedDB as unknown as IDBFactory, databaseName)
		: null;
	context?.after(() => { database?.close(); });
	const memory = getMemoryDatabase(databaseName);
	return {
		indexedDB,
		memory,
		repository: new LinkedOriginalRepository({
			memory,
			database: async () => database,
		}, { ...deterministicOptions(), ...limits }),
		recordCount: () => indexedDB
			? indexedDB.recordCount(databaseName, LINKED_ORIGINAL_STORE_NAME)
			: memory.linkedVideoOriginalBindings.size,
	};
}

export function deterministicOptions() {
	let token = 0;
	return {
		now: () => new Date(NOW),
		createBindingToken: () => {
			token += 1;
			return `binding_token_${String(token).padStart(8, '0')}`;
		},
	};
}
