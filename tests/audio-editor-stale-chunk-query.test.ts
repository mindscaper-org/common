/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { MediaAssetChunkRecords } from '../src/common/editor/storage/media-asset-chunk-records.ts';
import { MEDIA_ASSET_CHUNK_STORE_NAME } from '../src/common/editor/storage/media-asset-chunk-schema.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { SourceRecordRepository } from '../src/common/editor/storage/source-record-repository.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { InstrumentedKeyRange } from './helpers/instrumented-indexeddb-keys.ts';

for (const store of ['sourceChunks', MEDIA_ASSET_CHUNK_STORE_NAME] as const) {
	test(`cleanup of ${store} consults ownership before reading retained payloads`, async (context) => {
		const fixture = await storageFixture(context, store);
		for (let index = 0; index < 32; index++) {
			fixture.seed(`unrelated-key-${String(index).padStart(2, '0')}`, 'installed', 1, 262_144);
		}
		fixture.seed('old-orphan', 'orphan', 1);
		fixture.seed('recent', 'recent', 100);
		if (store === MEDIA_ASSET_CHUNK_STORE_NAME) {
			fixture.indexedDB.seedRecord(fixture.name, 'mediaAssets', { sourceId: 'published', mediaChunkToken: 'installed' });
		}
		await fixture.sweep(new Set(store === 'sourceChunks' ? ['installed'] : []));
		assert.deepEqual(fixture.payloadReads().sort(), ['old-orphan', 'recent']);
		assert.equal(fixture.valueCursorCount(), 0);
		assert.equal(fixture.indexedDB.recordCount(fixture.name, store), 33);
		assert.ok(fixture.keys().includes('recent'));
		assert.ok(!fixture.keys().includes('old-orphan'));
	});

	test(`cleanup of ${store} pages repeated index keys and removes unindexed legacy rows`, async (context) => {
		const fixture = await storageFixture(context, store, false);
		for (let index = 0; index < 19; index++) {
			fixture.seed(`g${String(index).padStart(2, '0')}`, 'alpha', 1);
			fixture.seed(`a${String(index).padStart(2, '0')}`, 'omega', 1);
			fixture.seed(`p${String(index).padStart(2, '0')}`, 'between', 1);
		}
		await fixture.sweep(new Set(['between']));
		assert.deepEqual(fixture.keys(), Array.from({ length: 19 }, (_, index) => `p${String(index).padStart(2, '0')}`));
		assert.equal(fixture.indexedDB.stats.activeTransactions, 0);

		fixture.seed('absent-token', undefined, 1);
		fixture.seed('boolean-token', false, 1);
		fixture.seed('recent-token', false, 100);
		fixture.seed('number-token', 7, 1);
		fixture.seed('empty-token', '', 1);
		await fixture.sweep(new Set(['between', '']));
		const kept = store === 'sourceChunks' ? ['empty-token', 'recent-token'] : [];
		assert.deepEqual(fixture.keys(), [...kept, ...Array.from({ length: 19 }, (_, index) => `p${String(index).padStart(2, '0')}`)].sort());
		assert.equal(fixture.indexedDB.stats.activeTransactions, 0);
	});

	test(`cleanup of ${store} also finds legacy rows written after the index coverage check`, async (context) => {
		const fixture = await storageFixture(context, store);
		fixture.seed('old-orphan', 'orphan', 1);
		const transact = fixture.database.transaction.bind(fixture.database);
		let seeded = false;
		context.mock.method(fixture.database, 'transaction', (stores: string | string[], mode?: IDBTransactionMode) => {
			if (!seeded && mode === 'readwrite') {
				seeded = true;
				fixture.seed('late-without-index-token', undefined, 1);
			}
			return transact(stores, mode);
		});
		await fixture.sweep(new Set());
		assert.ok(seeded);
		assert.deepEqual(fixture.keys(), []);
	});
}

test('cleanup consults an encoded spool root once for all of its chunks in each deletion page', async (context) => {
	const fixture = await storageFixture(context, MEDIA_ASSET_CHUNK_STORE_NAME);
	for (let index = 0; index < 6; index++) fixture.seed(`capture:${String(index)}`, 'capturing', 1);
	fixture.seed('orphan', 'orphan', 1);
	fixture.indexedDB.seedRecord(fixture.name, 'analysis', {
		key: 'framescaper-encoded-capture-spool-v1:project:late-spool', value: { spoolToken: 'capturing' },
	});
	await fixture.sweep(new Set());
	assert.deepEqual(fixture.keys(), Array.from({ length: 6 }, (_, index) => `capture:${String(index)}`));
	assert.equal(fixture.indexedDB.stats.keyCursorRequests.filter(({ store, index }) => store === 'analysis' && index === 'value.spoolToken').length, 2);
	assert.deepEqual(fixture.payloadReads(), ['orphan']);
});

async function storageFixture(context: TestContext, store: 'sourceChunks' | typeof MEDIA_ASSET_CHUNK_STORE_NAME, supportsContinuePrimaryKey = true) {
	const originalRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
	Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: InstrumentedKeyRange });
	context.after(() => {
		if (originalRange) Object.defineProperty(globalThis, 'IDBKeyRange', originalRange);
		else Reflect.deleteProperty(globalThis, 'IDBKeyRange');
	});
	const name = `stale-chunk-query-${crypto.randomUUID()}`;
	const indexedDB = createInstrumentedIndexedDB({ supportsContinuePrimaryKey });
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	context.after(() => database.close());
	const port = { memory: getMemoryDatabase(name), database: async () => database };
	return {
		database, indexedDB, name,
		seed(key: string, token: unknown, createdAt: number, bytes = 4) {
			const payload = new ArrayBuffer(bytes);
			const record = store === 'sourceChunks' ? { key, sourceToken: token, createdAt, payload }
				: { key, mediaChunkToken: token, createdAt, payloadBytes: payload, payloadEncoding: 'array-buffer-v1' };
			indexedDB.seedRecord(name, store, record);
		},
		sweep(retained: ReadonlySet<string>) {
			return store === 'sourceChunks' ? new SourceRecordRepository(port).cleanupStaleChunks(retained, 100)
				: new MediaAssetChunkRecords(port).cleanupStale(retained, 100);
		},
		keys(): string[] { return indexedDB.records(name, store).map(({ key }: { key: string }) => key); },
		payloadReads(): string[] {
			return indexedDB.stats.getRequests.filter(({ store: name }) => name === store).map(({ key }) => key);
		},
		valueCursorCount() {
			return indexedDB.stats.cursorRequests.filter(({ store: name }) => name === store).length;
		},
	};
}
