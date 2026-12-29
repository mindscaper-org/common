/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import {
	MediaAssetChunkRecords, mediaAssetChunkData, mediaAssetChunkKey,
} from '../src/common/editor/storage/media-asset-chunk-records.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { MEDIA_ASSET_STREAM_CHUNK_BYTES } from '../src/common/editor/storage/media-asset-chunk-schema.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { createRepairFixture } from './helpers/media-catalog-original-repair-fixture.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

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

test('cancellation between exact media reads refuses the next body before opening its transaction', async context => {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `cancel-media-read-${crypto.randomUUID()}`;
	const db = await openDatabase(indexedDB as unknown as IDBFactory, name);
	context.after(() => db.close());
	const chunks = new MediaAssetChunkRecords({ memory: getMemoryDatabase(name), database: async () => db });
	const token = 'cancel-stream', controller = new AbortController();
	for (const index of [0, 1]) {
		await chunks.write({
			key: mediaAssetChunkKey(token, index), mediaChunkToken: token, sourceId: 'original',
			index, createdAt: 1, byteLength: 1, payload: new Blob([Uint8Array.of(index)]),
		});
	}
	const reader = chunks.chunks(token, { count: 2, errorMessage: 'Incomplete media.', signal: controller.signal });
	try {
		assert.equal((await reader.next()).done, false);
		const reason = new Error('Cancel before the second body');
		controller.abort(reason);
		await assert.rejects(reader.next(), error => error === reason);
		assert.deepEqual(indexedDB.stats.getRequests.filter(({ store }) => store === 'mediaAssetChunks').map(({ key }) => key),
			[mediaAssetChunkKey(token, 0)]);
	} finally { await reader.return(undefined); }
});

test('retained media loads five byte-backed chunks in three bounded readonly transactions', async context => {
	const fixture = await createRepairFixture(context, 'chunks'), sourceId = 'multi-page-original';
	const page = MEDIA_ASSET_STREAM_CHUNK_BYTES;
	const bodies = createFixtureArray(4, (index) => new Uint8Array(page).fill(10 + index));
	bodies.push(Uint8Array.of(17, 91, 123));
	const hash = createHash('sha256');
	for (const body of bodies) hash.update(body);
	const writer = await fixture.media.beginAssetWrite(sourceId, { mimeType: 'application/octet-stream' },
		{ expectedBytes: page * 4 + 3, expectedSha256: hash.digest('hex') });
	for (const body of bodies) await writer.write(body);
	await writer.commit();

	fixture.transactions.length = 0;
	const body = await fixture.media.loadAsset(sourceId);
	assert.ok(body instanceof Blob);
	assert.equal(body.size, page * 4 + 3);
	assert.equal(body.type, 'application/octet-stream');
	for (let index = 0; index < 4; index += 1) {
		const part: Uint8Array = new Uint8Array(await body.slice(index * page, (index + 1) * page).arrayBuffer());
		assert.ok(part.every(value => value === 10 + index));
	}
	assert.deepEqual(new Uint8Array(await body.slice(page * 4).arrayBuffer()), Uint8Array.of(17, 91, 123));
	assert.equal(fixture.transactions.filter(({ names, mode }) => names.includes('mediaAssetChunks') && mode === 'readonly').length, 3);
	assert.equal(fixture.indexedDB.stats.activeTransactions, 0);
});
