/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
	EncodedCaptureSpoolRepository,
	ENCODED_CAPTURE_MAXIMUM_CHUNK_BYTES,
	type EncodedCaptureSpoolRecord,
} from '../src/common/editor/storage/encoded-capture-spool-repository.ts';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { KeyValueRepository } from '../src/common/editor/storage/key-value-repository.ts';
import { MediaAssetChunkRecords } from '../src/common/editor/storage/media-asset-chunk-records.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { OpfsRepository } from '../src/common/editor/storage/opfs-repository.ts';
import { OpfsPreferredEncodedCaptureChunkPort } from '../src/common/editor/storage/opfs-preferred-encoded-capture-chunk-port.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { MemorySyncWorker, workerOnlyRoot } from './helpers/memory-opfs-sync-worker.ts';

test('encoded capture passes verified bytes to the preferred IndexedDB fallback', async (context) => {
	const { values, chunks } = await storage(context);
	const preferred = new OpfsPreferredEncodedCaptureChunkPort({
		values, fallback: chunks, opfs: {
			async directory() { return null; },
			async planBlobWrite() { throw new Error('OPFS unavailable'); },
			async loadBinaryRecord() { throw new Error('OPFS unavailable'); },
			async deletePathExact() { throw new Error('OPFS unavailable'); },
		},
	});
	const spools = new EncodedCaptureSpoolRepository(values, preferred);
	const spool = await createSpool(spools);
	const size = ENCODED_CAPTURE_MAXIMUM_CHUNK_BYTES;
	const packet = new Blob([new Uint8Array(size).fill(41), Uint8Array.of(17, 200)]);
	const read = Blob.prototype.arrayBuffer;
	const sizes: number[] = [];
	context.mock.method(Blob.prototype, 'arrayBuffer', function countedBuffer(this: Blob) {
		sizes.push(this.size);
		return read.call(this);
	});
	const appended = await append(spools, spool, packet);
	assert.deepEqual(sizes, [size, 2]);
	assert.equal(await preferred.backend(spool.spoolToken), 'chunk-fallback');
	const parts = await collect(spools.read(appended));
	assert.equal(parts[0]?.payload.size, size);
	assert.deepEqual(new Uint8Array(await read.call(parts[0]!.payload)), new Uint8Array(size).fill(41));
	assert.deepEqual(new Uint8Array(await read.call(parts[1]!.payload)), Uint8Array.of(17, 200));
});

test('encoded capture passes verified bytes to the OPFS worker writer', async (context) => {
	const worker = new MemorySyncWorker();
	const opfs = new OpfsRepository({ preferOpfs: true, opfsRoot: workerOnlyRoot(), syncWorkerClient: worker });
	const port = { memory: getMemoryDatabase('opfs-capture-snapshot'), database: async () => null };
	const values = new KeyValueRepository(port, 'analysis');
	const chunks = new OpfsPreferredEncodedCaptureChunkPort({ values, opfs, fallback: new MediaAssetChunkRecords(port) });
	const spools = new EncodedCaptureSpoolRepository(values, chunks);
	const spool = await spools.create({
		projectId: 'snapshot-project', sessionId: 'snapshot-session', streamId: 'camera',
		spoolId: 'snapshot-spool', sourceId: 'snapshot-source', mimeType: 'video/webm',
	});
	const read = Blob.prototype.arrayBuffer;
	const sizes: number[] = [];
	context.mock.method(Blob.prototype, 'arrayBuffer', function countedBuffer(this: Blob) {
		sizes.push(this.size);
		return read.call(this);
	});
	const bytes = Uint8Array.of(11, 42, 215);
	const { spool: next } = await spools.append(spool, {
		sequence: 0, ptsMicroseconds: 0, durationMicroseconds: 1_000, payload: new Blob([bytes]),
	});
	assert.deepEqual(sizes, [3]);
	assert.equal(await chunks.backend(spool.spoolToken), 'opfs');
	assert.deepEqual([...worker.files.values()], [bytes]);
	const recovered = spools.read(await spools.reconcileAppend(next, next));
	const verified = await recovered.next();
	assert.equal(verified.done, false);
	assert.deepEqual(new Uint8Array(await read.call(verified.value.payload)), bytes);
	assert.equal((await recovered.next()).done, true);
});

test('encoded capture takes the genuine Blob view before measuring or slicing a packet', async (context) => {
	const { spools } = await storage(context);
	const spool = await createSpool(spools);
	const packet = new Blob(['capture']);
	Object.defineProperty(packet, 'size', { value: 0 });
	Object.defineProperty(packet, 'slice', { value: () => { throw new Error('shadowed packet slice'); } });
	const [chunk] = await collect(spools.read(await append(spools, spool, packet)));
	assert.equal(await chunk?.payload.text(), 'capture');
});

test('encoded capture rejects a failed buffer digest before allocating a Blob', async (context) => {
	const { spools, changeChunk } = await storage(context);
	const spool = await append(spools, await createSpool(spools), new Blob(['capture']));
	changeChunk(0, { payloadBytes: new ArrayBuffer(7) });
	const NativeBlob = Blob;
	let allocations = 0;
	context.mock.method(globalThis, 'Blob', new Proxy(NativeBlob, {
		construct(target, args, newTarget) {
			allocations += 1;
			return Reflect.construct(target, args, newTarget);
		},
	}));
	await assert.rejects(collect(spools.read(spool)), /digest changed/iu);
	assert.equal(allocations, 0);
});

for (const [field, value, index] of [
	['packetChunkCount', 3, 0],
	['packetPtsMicroseconds', 1, 1],
	['packetDurationMicroseconds', 999, 0],
] as const) {
	test(`encoded capture rejects split packet fragments with conflicting ${field}`, async (context) => {
		const { spools, changeChunk } = await storage(context);
		const spool = await append(spools, await createSpool(spools),
			new Blob([new Uint8Array(ENCODED_CAPTURE_MAXIMUM_CHUNK_BYTES + 1)]));
		changeChunk(index, { [field]: value });
		const parts = spools.read(spool);
		assert.equal((await parts.next()).done, false);
		await assert.rejects(parts.next(), /packet chunk geometry/iu);
	});
}

test('encoded capture rejects a middle packet whose time no longer follows the previous packet', async (context) => {
	const { spools, changeChunk } = await storage(context);
	let spool = await createSpool(spools);
	for (const text of ['a', 'b', 'c']) spool = await append(spools, spool, new Blob([text]));
	changeChunk(1, { packetPtsMicroseconds: 1_500 });
	const parts = spools.read(spool);
	assert.equal((await parts.next()).done, false);
	await assert.rejects(parts.next(), /timestamps must be contiguous/iu);
});

async function storage(context: TestContext) {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `encoded-capture-integrity-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	context.after(() => database.close());
	const port = { memory: getMemoryDatabase(name), database: async () => database };
	const values = new KeyValueRepository(port, 'analysis');
	const chunks = new MediaAssetChunkRecords(port);
	return {
		values, chunks, spools: new EncodedCaptureSpoolRepository(values, chunks),
		changeChunk(index: number, patch: Record<string, unknown>) {
			const stored = (indexedDB.records(name, 'mediaAssetChunks') as Record<string, unknown>[])[index];
			assert.ok(stored);
			indexedDB.seedRecord(name, 'mediaAssetChunks', { ...stored, ...patch });
		},
	};
}

function createSpool(spools: EncodedCaptureSpoolRepository) {
	return spools.create({
		projectId: 'integrity-project', sessionId: 'integrity-session', streamId: 'camera',
		spoolId: 'integrity-spool', sourceId: 'camera-source', mimeType: 'video/webm',
	});
}

async function append(spools: EncodedCaptureSpoolRepository, spool: EncodedCaptureSpoolRecord, payload: Blob) {
	const { spool: next } = await spools.append(spool, {
		sequence: spool.packetCount, ptsMicroseconds: spool.lastPtsEndMicroseconds ?? 0,
		durationMicroseconds: 1_000, payload,
	});
	return spools.reconcileAppend(next, next);
}

async function collect<Value>(parts: AsyncIterable<Value>): Promise<Value[]> {
	const values: Value[] = [];
	for await (const part of parts) values.push(part);
	return values;
}
