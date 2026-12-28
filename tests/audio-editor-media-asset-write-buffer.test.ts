/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';

import { createProjectStore } from '../src/common/editor/storage.js';
import { MEDIA_ASSET_STREAM_CHUNK_BYTES as CHUNK_BYTES } from '../src/common/editor/storage/media-asset-chunk-schema.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

test('admitting a media writer and writing an empty view allocate no pending body', async (context) => {
	const fixture = await storageFixture(context);
	const empty = new Uint8Array();
	const allocations = countByteAllocations(context);
	const writer = await fixture.begin(CHUNK_BYTES, 'a'.repeat(64));
	await writer.write(empty);
	await writer.abort();
	assert.deepEqual(allocations.filter(size => size === CHUNK_BYTES), []);
	assert.equal(fixture.indexedDB.recordCount(fixture.name, 'mediaAssetChunks'), 0);
});

test('streamed media reuses one body buffer through multiple chunk receipts and a final tail', async (context) => {
	const fixture = await storageFixture(context);
	const original = new Uint8Array(CHUNK_BYTES * 2 + 23);
	original.fill(0x67, 0, CHUNK_BYTES);
	original.fill(0x54, CHUNK_BYTES, CHUNK_BYTES * 2);
	original.fill(0x39, CHUNK_BYTES * 2);
	const allocations = countByteAllocations(context);
	const writer = await fixture.begin(original.byteLength, hash(original));
	await writer.write(original.subarray(0, CHUNK_BYTES));
	await writer.write(original.subarray(CHUNK_BYTES, CHUNK_BYTES * 2));
	await writer.write(original.subarray(CHUNK_BYTES * 2));
	await writer.commit();

	const loaded = await fixture.store.loadMediaAsset('writer-source');
	assert.ok(loaded instanceof Blob);
	assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), original);
	assert.deepEqual(allocations.filter(size => size === CHUNK_BYTES), [CHUNK_BYTES]);
});

test('an emission which fits snapshots into the accumulator before waiting on its lease', async (context) => {
	const fixture = await storageFixture(context);
	const input = new Uint8Array(8_191).fill(0x23);
	const second = new Uint8Array(8_193).fill(0x74);
	const expected = new Uint8Array(input.byteLength + second.byteLength);
	expected.set(input);
	expected.set(second, input.byteLength);
	const writer = await fixture.begin(expected.byteLength, hash(expected));
	const allocations = countByteAllocations(context);

	const firstReceipt = writer.write(input);
	input.fill(0);
	await firstReceipt;
	const secondReceipt = writer.write(second);
	second.fill(0);
	await secondReceipt;
	await writer.commit();

	const loaded = await fixture.store.loadMediaAsset('writer-source');
	assert.ok(loaded instanceof Blob);
	assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), expected);
	assert.deepEqual(allocations.filter(size => size === input.byteLength || size === second.byteLength), []);
});

test('the final short view is staged without slicing its backing bytes', async (context) => {
	const fixture = await storageFixture(context);
	const original = new Uint8Array(CHUNK_BYTES + 23).fill(0x46);
	const writer = await fixture.begin(original.byteLength, hash(original));
	await writer.write(original.subarray(0, CHUNK_BYTES));
	await writer.write(original.subarray(CHUNK_BYTES));
	const nativeSlice = Uint8Array.prototype.slice;
	const copied: number[] = [];
	context.mock.method(Uint8Array.prototype, 'slice', function countTailCopy(this: Uint8Array, start?: number, end?: number) {
		const part = nativeSlice.call(this, start, end);
		if (this.byteLength === CHUNK_BYTES && part.byteLength === 23) copied.push(part.byteLength);
		return part;
	});
	await writer.commit();
	assert.deepEqual(copied, []);
	const loaded = await fixture.store.loadMediaAsset('writer-source');
	assert.ok(loaded instanceof Blob);
	assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), original);
});

test('an emission crossing a chunk boundary keeps its owned remainder and exact output', async (context) => {
	const fixture = await storageFixture(context);
	const original = new Uint8Array(CHUNK_BYTES + 107);
	original.fill(0x13, 0, CHUNK_BYTES - 41);
	original.fill(0x95, CHUNK_BYTES - 41);
	const writer = await fixture.begin(original.byteLength, hash(original));
	await writer.write(original.subarray(0, CHUNK_BYTES - 41));
	const crossing = original.slice(CHUNK_BYTES - 41);
	const receipt = writer.write(crossing);
	crossing.fill(0);
	await receipt;
	await writer.commit();

	const loaded = await fixture.store.loadMediaAsset('writer-source');
	assert.ok(loaded instanceof Blob);
	assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), original);
});

test('a crossing emission copies only its short remainder into a separate buffer', async (context) => {
	const fixture = await storageFixture(context);
	const initial = Uint8Array.of(0x31);
	const backing = new Uint8Array(CHUNK_BYTES + 2).fill(0x26);
	const crossing = backing.subarray(1, -1);
	crossing[CHUNK_BYTES - 1] = 0xa2;
	const expected = new Uint8Array(CHUNK_BYTES + 1);
	expected.set(initial);
	expected.set(crossing, 1);
	const writer = await fixture.begin(expected.byteLength, hash(expected));
	await writer.write(initial);
	const allocations = countByteAllocations(context);
	const nativeSlice = Uint8Array.prototype.slice;
	const copied: number[] = [];
	context.mock.method(Uint8Array.prototype, 'slice', function countRemainder(this: Uint8Array, start?: number, end?: number) {
		const part = nativeSlice.call(this, start, end);
		if (this.byteLength === CHUNK_BYTES) copied.push(part.byteLength);
		return part;
	});
	Object.defineProperty(crossing, 'subarray', { value: () => { throw new Error('Caller override must remain unused.'); } });

	const receipt = writer.write(crossing);
	backing.fill(0);
	await receipt;
	await writer.commit();

	const loaded = await fixture.store.loadMediaAsset('writer-source');
	assert.ok(loaded instanceof Blob);
	assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), expected);
	assert.deepEqual({ fullAllocations: allocations.filter(size => size === CHUNK_BYTES), copied },
		{ fullAllocations: [], copied: [1] });
});

test('streamed media uses the genuine caller view extent and byte offset', async (context) => {
	const fixture = await storageFixture(context);
	const backing = Uint8Array.of(0xff, 0x11, 0x22, 0x33, 0xee);
	const input = backing.subarray(1, 4);
	const expected = input.slice();
	Object.defineProperties(input, {
		byteLength: { value: 5 },
		byteOffset: { value: 0 },
		buffer: { value: new ArrayBuffer(0) },
	});
	const writer = await fixture.begin(expected.byteLength, hash(expected));
	const receipt = writer.write(input);
	backing.fill(0);
	await receipt;
	await writer.commit();

	const loaded = await fixture.store.loadMediaAsset('writer-source');
	assert.ok(loaded instanceof Blob);
	assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), expected);
});

async function storageFixture(context: TestContext) {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `media-write-buffer-${crypto.randomUUID()}`;
	const store = createProjectStore({ indexedDB, memoryFallback: false, preferOpfs: false, databaseName: name });
	context.after(() => store.close());
	await store.ready();
	return {
		indexedDB, name, store,
		begin(expectedBytes: number, expectedSha256: string) {
			return store.beginMediaAssetWrite('writer-source', { mimeType: 'application/octet-stream' }, {
				expectedBytes, expectedSha256,
			});
		},
	};
}

function countByteAllocations(context: TestContext): number[] {
	const sizes: number[] = [];
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Uint8Array')!;
	Object.defineProperty(globalThis, 'Uint8Array', {
		...descriptor,
		value: new Proxy(Uint8Array, {
			construct(target, args, newTarget) {
				if (typeof args[0] === 'number') sizes.push(args[0]);
				return Reflect.construct(target, args, newTarget);
			},
		}),
	});
	context.after(() => { Object.defineProperty(globalThis, 'Uint8Array', descriptor); });
	return sizes;
}

function hash(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}
