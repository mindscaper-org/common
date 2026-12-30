/* SPDX-License-Identifier: AGPL-3.0-only */

import { readCursorPage, readKeyCursorPage, request, transact } from '../../media/indexeddb.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

const CHUNK_SWEEP_PAGE_SIZE = 8;

interface StaleChunkQuery {
	readonly chunkStore: string;
	readonly tokenIndex: 'sourceToken' | 'mediaChunkToken';
	readonly referenceStores: readonly string[];
	readonly retainedTokens: ReadonlySet<string>;
	readonly stale: (value: unknown) => boolean;
	readonly referenceCheck: (stores: Readonly<Record<string, IDBObjectStore>>) => (token: unknown) => Promise<boolean>;
}

interface ChunkPosition {
	readonly key: IDBValidKey;
	readonly primaryKey: IDBValidKey;
}

/** Read ownership and timestamps within each bounded deleting transaction. */
export async function deleteStaleIndexedChunks(database: IDBDatabase, options: StaleChunkQuery): Promise<void> {
	const { chunkStore, referenceStores, tokenIndex, retainedTokens, stale, referenceCheck } = options;
	let useIndex = await indexCoversChunkStore(database, chunkStore, tokenIndex);
	let after: ChunkPosition | undefined;
	while (true) {
		const next: ChunkPosition | undefined = await transact(database, [chunkStore, ...referenceStores], 'readwrite', async stores => {
			const store = stores[chunkStore]!;
			const referenced = referenceCheck(stores);
			if (!useIndex) {
				// Rows without indexable tokens still participate in the ordinary sweep.
				const page = await readCursorPage(store, {
					afterPrimaryKey: after?.primaryKey,
					limit: CHUNK_SWEEP_PAGE_SIZE,
					project: (value, primaryKey) => ({ value, primaryKey, key: primaryKey }),
				});
				for (const { value, primaryKey } of page) {
					const token = value && typeof value === 'object' ? (value as Record<string, unknown>)[tokenIndex] : undefined;
					if (stale(value) && !await referenced(token)) await request(store.delete(primaryKey));
				}
				return page.length === CHUNK_SWEEP_PAGE_SIZE ? page.at(-1) : undefined;
			}
			const page = await readKeyCursorPage(store.index(tokenIndex), {
				query: after && globalThis.IDBKeyRange?.lowerBound(after.key),
				afterIndexKey: after?.key,
				afterPrimaryKey: after?.primaryKey,
				limit: CHUNK_SWEEP_PAGE_SIZE,
			});
			for (const { key: token, primaryKey } of page) {
				if (isNonEmptyString(token) && retainedTokens.has(token)) continue;
				if (await referenced(token)) continue;
				if (stale(await request(store.get(primaryKey)))) await request(store.delete(primaryKey));
			}
			return page.length === CHUNK_SWEEP_PAGE_SIZE ? page.at(-1) : undefined;
		});
		if (next) {
			after = next;
			continue;
		}
		// A legacy writer may have added an unindexed row between pages.
		if (!useIndex || await indexCoversChunkStore(database, chunkStore, tokenIndex)) return;
		useIndex = false;
		after = undefined;
	}
}

function indexCoversChunkStore(database: IDBDatabase, storeName: string, indexName: string): Promise<boolean> {
	return transact(database, storeName, 'readonly', async stores => {
		const store = stores[storeName]!;
		if (!store.indexNames.contains(indexName)) return false;
		const index = store.index(indexName);
		if (index.multiEntry || index.keyPath !== indexName) return false;
		const [rows, indexedRows] = await Promise.all([request(store.count()), request(index.count())]);
		return rows === indexedRows;
	});
}
