/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { MediaAssetChunkRecords, mediaAssetChunkKey, type MediaAssetChunkRecord } from '../src/common/editor/storage/media-asset-chunk-records.ts';
import { MEDIA_ASSET_CHUNK_STORE_NAME } from '../src/common/editor/storage/media-asset-chunk-schema.ts';
import { MediaAssetStagingRepository } from '../src/common/editor/storage/media-asset-staging-repository.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

function mediaChunk(sourceId: string, mediaChunkToken: string, index = 0): MediaAssetChunkRecord {
	return {
		key: mediaAssetChunkKey(mediaChunkToken, index), sourceId, mediaChunkToken, index,
		payload: new Blob([Uint8Array.of(17, 19)]), byteLength: 2, createdAt: 1,
	};
}

void test('in-memory media cleanup keeps a chunk from a lease admitted after the retention inventory', async () => {
	const memory = getMemoryDatabase(`media-chunk-retention-${crypto.randomUUID()}`);
	const port = { memory, database: async () => null };
	const staging = new MediaAssetStagingRepository(port), chunks = new MediaAssetChunkRecords(port);
	const captured = await staging.activeIdentities();
	assert.equal(captured.mediaChunkTokens.size, 0);
	const live = mediaChunk('original', 'live');
	const lease = await staging.acquire(live.sourceId, { mediaChunkToken: live.mediaChunkToken }, null);
	try {
		await chunks.write(live, null, lease);
		await chunks.write(mediaChunk('unused', 'orphan'));
		await chunks.cleanupStale(captured.mediaChunkTokens, 100);
		const kept = memory.mediaAssetChunks.get(live.key) as MediaAssetChunkRecord | undefined;
		assert.ok(kept);
		assert.deepEqual(new Uint8Array(await kept.payload.arrayBuffer()), Uint8Array.of(17, 19));
		assert.equal(memory.mediaAssetChunks.size, 1);
	} finally { await lease.release(); }
	await chunks.cleanupStale(captured.mediaChunkTokens, 100);
	assert.equal(memory.mediaAssetChunks.size, 0);
});

void test('IndexedDB media cleanup checks late reference keys without fetching referenced values', async t => {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `media-chunk-retention-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	t.after(() => database.close());
	const port = { memory: getMemoryDatabase(name), database: async () => database };
	const staging = new MediaAssetStagingRepository(port), chunks = new MediaAssetChunkRecords(port);
	const captured = await staging.activeIdentities();
	const lease = await staging.acquire('video', { mediaChunkToken: 'staged' }, database);
	try {
		indexedDB.seedRecord(name, 'mediaAssets', {
			sourceId: 'original', mediaChunkToken: 'published', probe: new Blob([new Uint8Array(65_536)]),
		});
		for (let index = 0; index < 3; index++) {
			await chunks.write(mediaChunk('video', 'staged', index), database, lease);
			await chunks.write(mediaChunk('original', 'published', index));
		}
		await chunks.write(mediaChunk('unused', 'orphan'));
		indexedDB.stats.cursorRequests.length = 0;
		indexedDB.stats.keyCursorRequests.length = 0;
		await chunks.cleanupStale(captured.mediaChunkTokens, 100);
		assert.equal(indexedDB.recordCount(name, MEDIA_ASSET_CHUNK_STORE_NAME), 6);
		const valueCursors = indexedDB.stats.cursorRequests.filter(({ index }: { index: string }) => index === 'mediaChunkToken');
		const keyCursors = indexedDB.stats.keyCursorRequests.filter(({ store: scannedStore, index }) =>
			index === 'mediaChunkToken' && scannedStore !== MEDIA_ASSET_CHUNK_STORE_NAME);
		const payloadBytes = valueCursors.reduce((sum: number, row: { blobBytesDelivered: number }) => sum + row.blobBytesDelivered, 0);
		t.diagnostic(`reference value cursors ${valueCursors.length}, key cursors ${keyCursors.length}, Blob bytes ${payloadBytes}`);
		assert.equal(valueCursors.length, 0);
		assert.equal(keyCursors.length, 5, 'Each index is consulted once per token per deletion page.');
	} finally { await lease.release(); }
});
