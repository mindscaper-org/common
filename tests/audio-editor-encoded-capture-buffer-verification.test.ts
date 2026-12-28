/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesToHex } from '@noble/hashes/utils.js';

import {
	EncodedCaptureSpoolRepository,
	ENCODED_CAPTURE_MAXIMUM_CHUNK_BYTES,
} from '../src/common/editor/storage/encoded-capture-spool-repository.ts';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { KeyValueRepository } from '../src/common/editor/storage/key-value-repository.ts';
import { MediaAssetChunkRecords } from '../src/common/editor/storage/media-asset-chunk-records.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

test('encoded capture recovery verifies stored buffers and preserves an injected Blob digest', async (context) => {
	const indexedDB = createInstrumentedIndexedDB();
	const databaseName = `encoded-capture-buffer-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, databaseName);
	context.after(() => database.close());
	const port = { memory: getMemoryDatabase(databaseName), database: async () => database };
	const values = new KeyValueRepository(port, 'analysis');
	const chunks = new MediaAssetChunkRecords(port);
	const spools = new EncodedCaptureSpoolRepository(values, chunks);
	const spool = await spools.create({
		projectId: 'project-buffer', sessionId: 'session-buffer', streamId: 'camera-stream',
		spoolId: 'camera-spool', sourceId: 'camera-source', mimeType: 'video/webm',
	});
	const bytes = new Uint8Array(ENCODED_CAPTURE_MAXIMUM_CHUNK_BYTES + 3).fill(0x31);
	const appended = await spools.append(spool, {
		sequence: 0, ptsMicroseconds: 1_000, durationMicroseconds: 2_000, payload: new Blob([bytes]),
	});
	const { packetCount, chunkCount, byteLength, firstPtsMicroseconds, lastPtsEndMicroseconds } = appended.spool;
	const acknowledged = await spools.reconcileAppend(appended.spool, {
		packetCount, chunkCount, byteLength, firstPtsMicroseconds, lastPtsEndMicroseconds,
	});

	const original = Blob.prototype.arrayBuffer;
	const blobReads: number[] = [];
	context.mock.method(Blob.prototype, 'arrayBuffer', function countedBuffer(this: Blob) {
		blobReads.push(this.size);
		return original.call(this);
	});
	const readChunks = await collect(spools.read(acknowledged));
	const [first, last] = readChunks;
	assert.ok(first && last);
	assert.deepEqual(new Uint8Array(await original.call(first.payload)), bytes.subarray(0, ENCODED_CAPTURE_MAXIMUM_CHUNK_BYTES));
	assert.deepEqual(new Uint8Array(await original.call(last.payload)), bytes.subarray(ENCODED_CAPTURE_MAXIMUM_CHUNK_BYTES));
	assert.deepEqual(blobReads, []);

	const customReads: number[] = [];
	const custom = new EncodedCaptureSpoolRepository(values, chunks, {
		async digest(payload) {
			assert.ok(payload instanceof Blob);
			customReads.push(payload.size);
			return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', await original.call(payload))));
		},
	});
	assert.deepEqual((await collect(custom.read(acknowledged))).map(({ sha256 }) => sha256),
		readChunks.map(({ sha256 }) => sha256));
	assert.deepEqual(customReads, [ENCODED_CAPTURE_MAXIMUM_CHUNK_BYTES, 3]);

	const [firstStored] = indexedDB.records(databaseName, 'mediaAssetChunks') as Array<Record<string, unknown>>;
	assert.ok(firstStored?.payloadBytes instanceof ArrayBuffer);
	indexedDB.seedRecord(databaseName, 'mediaAssetChunks', {
		...firstStored, payloadBytes: new ArrayBuffer(firstStored.payloadBytes.byteLength),
	});
	await assert.rejects(collect(spools.read(acknowledged)), /digest changed/iu);
});

async function collect<Value>(values: AsyncIterable<Value>): Promise<Value[]> {
	const collected: Value[] = [];
	for await (const value of values) collected.push(value);
	return collected;
}
