/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { MediaAssetChunkRecords, mediaAssetChunkKey } from '../src/common/editor/storage/media-asset-chunk-records.ts';
import { MEDIA_ASSET_CHUNK_STORE_NAME } from '../src/common/editor/storage/media-asset-chunk-schema.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

for (const tail of [false, true]) {
	test(`owned IndexedDB ${tail ? 'tail' : 'stream'} deletion validates durable bytes without rebuilding Blobs`, async (context) => {
		const fixture = await storageFixture(context);
		for (let index = 0; index < 32; index++) fixture.seed(index, { payloadBytes: new ArrayBuffer(262_144), byteLength: 262_144 });
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'Blob')!;
		let allocatedBytes = 0;
		Object.defineProperty(globalThis, 'Blob', {
			...previous,
			value: new Proxy(Blob, {
				construct(target, args, newTarget) {
					const parts = args[0] as unknown;
					if (Array.isArray(parts)) {
						for (const part of parts) if (part instanceof ArrayBuffer) allocatedBytes += part.byteLength;
					}
					return Reflect.construct(target, args, newTarget);
				},
			}),
		});
		context.after(() => { Object.defineProperty(globalThis, 'Blob', previous); });
		const deleted = tail ? await fixture.records.deleteTailOwned('capture-token', 'capture-source', 31)
			: await fixture.records.deleteOwned('capture-token', 'capture-source');

		assert.equal(deleted, true);
		assert.equal(allocatedBytes, 0);
		assert.equal(fixture.count(), tail ? 31 : 0);
	});
}

test('owned durable chunk deletion rolls back when any stored byte length or owner is inconsistent', async (context) => {
	const fixture = await storageFixture(context);
	fixture.seed(0);
	fixture.seed(1, { byteLength: 3 });
	fixture.seed(2);
	assert.equal(await fixture.records.deleteOwned('capture-token', 'capture-source'), false);
	assert.equal(fixture.count(), 3);

	fixture.seed(1);
	fixture.seed(2, { sourceId: 'foreign-source' });
	assert.equal(await fixture.records.deleteTailOwned('capture-token', 'capture-source', 1), false);
	assert.equal(fixture.count(), 3);

	fixture.seed(2);
	assert.equal(await fixture.records.deleteTailOwned('capture-token', 'capture-source', 1), true);
	assert.equal(fixture.count(), 1);
});

test('owned chunk deletion still accepts previously persisted Blob rows', async (context) => {
	const fixture = await storageFixture(context);
	fixture.indexedDB.seedRecord(fixture.name, MEDIA_ASSET_CHUNK_STORE_NAME, {
		key: mediaAssetChunkKey('capture-token', 0), mediaChunkToken: 'capture-token', sourceId: 'capture-source',
		index: 0, byteLength: 2, payload: new Blob([Uint8Array.of(17, 19)]), createdAt: 1,
	});
	assert.equal(await fixture.records.deleteOwned('capture-token', 'capture-source'), true);
	assert.equal(fixture.count(), 0);
});

test('memory tail deletion refuses an invalid row without erasing any of the owned tail', async () => {
	const memory = getMemoryDatabase(`invalid-chunk-tail-${crypto.randomUUID()}`);
	const records = new MediaAssetChunkRecords({ memory, database: async () => null });
	const token = 'capture-token', sourceId = 'capture-source';
	const key = (index: number) => mediaAssetChunkKey(token, index);
	for (const index of [0, 1, 2]) {
		memory.mediaAssetChunks.set(key(index), { key: key(index), sourceId, mediaChunkToken: token,
			index, byteLength: index === 2 ? 3 : 2, payload: new Blob(['ok']), createdAt: 1 });
	}
	assert.equal(await records.deleteTailOwned(token, sourceId, 1), false);
	assert.deepEqual([...memory.mediaAssetChunks.keys()], [key(0), key(1), key(2)]);
	memory.mediaAssetChunks.delete(key(2));
	assert.equal(await records.deleteTailOwned(token, sourceId, 1), true);
	assert.deepEqual([...memory.mediaAssetChunks.keys()], [key(0)]);
});

test('owned memory deletion validates byte-backed metadata without constructing a Blob', async context => {
	const memory = getMemoryDatabase(`byte-chunk-delete-${crypto.randomUUID()}`);
	const records = new MediaAssetChunkRecords({ memory, database: async () => null });
	const token = 'capture-token', key = mediaAssetChunkKey(token, 0);
	memory.mediaAssetChunks.set(key, { key, sourceId: 'capture-source', mediaChunkToken: token, index: 0,
		byteLength: 2, payloadEncoding: 'array-buffer-v1', payloadBytes: new ArrayBuffer(2), createdAt: 1 });
	let constructed = 0;
	context.mock.method(globalThis, 'Blob', new Proxy(Blob, {
		construct(target, args, newTarget) {
			constructed += 1;
			return Reflect.construct(target, args, newTarget);
		},
	}));
	assert.equal(await records.deleteOwned(token, 'capture-source'), true);
	assert.equal(memory.mediaAssetChunks.size, 0);
	assert.equal(constructed, 0);
});

async function storageFixture(context: TestContext) {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `owned-chunk-deletion-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	context.after(() => database.close());
	const records = new MediaAssetChunkRecords({ memory: getMemoryDatabase(name), database: async () => database });
	return {
		indexedDB, name, records,
		seed(index: number, overrides?: Readonly<Record<string, unknown>>) {
			indexedDB.seedRecord(name, MEDIA_ASSET_CHUNK_STORE_NAME, {
				key: mediaAssetChunkKey('capture-token', index), sourceId: 'capture-source', mediaChunkToken: 'capture-token',
				index, byteLength: 2, payloadEncoding: 'array-buffer-v1', payloadBytes: Uint8Array.of(17, 19).buffer,
				createdAt: 1, ...overrides,
			});
		},
		count() { return indexedDB.recordCount(name, MEDIA_ASSET_CHUNK_STORE_NAME); },
	};
}
