/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import {
	MediaAssetChunkRecords, mediaAssetChunkData, mediaAssetChunkKey,
} from '../src/common/editor/storage/media-asset-chunk-records.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

test('IndexedDB counts chunks and loads the first exact key in one readonly transaction', async (context) => {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `media-read-transactions-${crypto.randomUUID()}`;
	const db = await openDatabase(indexedDB as unknown as IDBFactory, name);
	context.after(() => db.close());
	const chunks = new MediaAssetChunkRecords({ memory: getMemoryDatabase(name), database: async () => db });
	const token = 'retained-media';
	const storeName = 'mediaAssetChunks';
	for (const index of [0, 1]) {
		indexedDB.seedRecord(name, storeName, {
			key: mediaAssetChunkKey(token, index), mediaChunkToken: token, sourceId: 'original',
			index, createdAt: 1, byteLength: 1, payload: new Blob([Uint8Array.of(index)]),
		});
	}
	const nativeTransaction = db.transaction.bind(db);
	let transactions = 0;
	context.mock.method(db, 'transaction', (stores: string | string[], mode?: IDBTransactionMode, options?: IDBTransactionOptions) => {
		if ([stores].flat().includes(storeName) && mode === 'readonly') transactions++;
		return nativeTransaction(stores, mode, options);
	});

	const reader = chunks.chunks(token);
	try {
		const first = await reader.next();
		assert.ok(!first.done);
		assert.equal(mediaAssetChunkData(first.value.value)?.index, 0);
		assert.equal(transactions, 1);
		assert.equal(indexedDB.stats.activeTransactions, 0);
		const second = await reader.next();
		assert.ok(!second.done);
		assert.equal(mediaAssetChunkData(second.value.value)?.index, 1);
		assert.equal(transactions, 2);
		assert.equal(indexedDB.stats.activeTransactions, 0);
		assert.equal((await reader.next()).done, true);
	} finally { await reader.return(undefined); }
	assert.deepEqual(indexedDB.stats.getRequests.filter(({ store }) => store === storeName).map(({ key }) => key),
		[mediaAssetChunkKey(token, 0), mediaAssetChunkKey(token, 1)]);

	const empty = chunks.chunks('unknown-media');
	assert.equal((await empty.next()).done, true);
	assert.equal(transactions, 3);
	assert.equal(indexedDB.stats.getRequests.filter(({ store }) => store === storeName).length, 2);
});
