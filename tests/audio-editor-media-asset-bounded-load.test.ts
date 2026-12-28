/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';

import { createProjectStore } from '../src/common/editor/storage.js';
import { mediaAssetChunkKey } from '../src/common/editor/storage/media-asset-chunk-records.ts';
import {
	MEDIA_ASSET_CHUNK_STORAGE_TYPE, MEDIA_ASSET_STREAM_CHUNK_BYTES as CHUNK_BYTES,
} from '../src/common/editor/storage/media-asset-chunk-schema.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

test('a media inventory count mismatch rejects before reading any stored chunk bodies', async (context) => {
	const fixture = await createFixture(context);
	fixture.asset('extra', Uint8Array.of(0x21));
	fixture.chunk('extra', 0, Uint8Array.of(0x21));
	fixture.chunk('extra', 1, Uint8Array.of(0x52));
	fixture.asset('missing', new Uint8Array(CHUNK_BYTES + 1));
	fixture.chunk('missing', 0, new Uint8Array(CHUNK_BYTES));
	fixture.asset('unexpected-empty-body', new Uint8Array());
	fixture.chunk('unexpected-empty-body', 0, Uint8Array.of(0x44));

	for (const sourceId of ['extra', 'missing', 'unexpected-empty-body']) {
		await assert.rejects(fixture.store.loadMediaAsset(sourceId), /media asset is missing/iu);
	}
	assert.equal(fixture.indexedDB.stats.getRequests.filter(({ store }) => store === 'mediaAssetChunks').length, 0);
	assert.equal(fixture.indexedDB.stats.countRequests.filter(({ store }) => store === 'mediaAssetChunks').length, 3);
});

test('a single byte-backed media chunk creates one result Blob after digest verification', async (context) => {
	const fixture = await createFixture(context);
	const bytes = new Uint8Array(64 * 1024).fill(0x43);
	fixture.asset('single', bytes);
	fixture.chunk('single', 0, bytes);
	fixture.asset('corrupt-single', bytes);
	fixture.chunk('corrupt-single', 0, new Uint8Array(bytes.byteLength));
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Blob')!;
	const constructed: number[] = [];
	Object.defineProperty(globalThis, 'Blob', {
		...descriptor,
		value: new Proxy(Blob, {
			construct(target, args, newTarget) {
				const blob = Reflect.construct(target, args, newTarget) as Blob;
				constructed.push(blob.size);
				return blob;
			},
		}),
	});
	context.after(() => { Object.defineProperty(globalThis, 'Blob', descriptor); });

	await assert.rejects(fixture.store.loadMediaAsset('corrupt-single'), /media asset is missing/iu);
	assert.deepEqual(constructed, []);
	const loaded = await fixture.store.loadMediaAsset('single');
	assert.ok(loaded instanceof Blob);
	assert.equal(loaded.type, 'application/octet-stream');
	assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), bytes);
	assert.deepEqual(constructed, [bytes.byteLength]);
});

test('bounded retained loads stop before reading a second body after geometry refusal or cancellation', async context => {
	const fixture = await createFixture(context);
	const bytes = new Uint8Array(CHUNK_BYTES + 1);
	for (const sourceId of ['foreign', 'cancelled']) {
		fixture.asset(sourceId, bytes);
		fixture.chunk(sourceId, 0, bytes.subarray(0, CHUNK_BYTES), sourceId === 'foreign' ? { sourceId: 'other' } : {});
		fixture.chunk(sourceId, 1, bytes.subarray(CHUNK_BYTES));
	}
	const reads = () => fixture.indexedDB.stats.getRequests.filter(({ store }) => store === 'mediaAssetChunks').map(({ key }) => key);
	await assert.rejects(fixture.store.loadMediaAsset('foreign'), /media asset is missing/iu);
	assert.deepEqual(reads(), [mediaAssetChunkKey(token('foreign'), 0)]);

	const controller = new AbortController(), reason = new Error('Cancel during the first chunk read');
	fixture.indexedDB.stats.getRequests.length = 0;
	fixture.indexedDB.onNextGetForStore('mediaAssetChunks', () => controller.abort(reason));
	await assert.rejects(fixture.store.loadMediaAsset('cancelled', { signal: controller.signal }), error => error === reason);
	assert.deepEqual(reads(), [mediaAssetChunkKey(token('cancelled'), 0)]);
	assert.equal(fixture.indexedDB.stats.activeTransactions, 0);
});

async function createFixture(context: TestContext) {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `bounded-retained-media-${crypto.randomUUID()}`;
	const store = createProjectStore({ indexedDB, memoryFallback: false, preferOpfs: false, databaseName: name });
	context.after(() => store.close());
	await store.ready();
	return {
		indexedDB, store,
		asset(sourceId: string, bytes: Uint8Array) {
			indexedDB.seedRecord(name, 'mediaAssets', {
				sourceId, mediaChunkToken: token(sourceId), storage: MEDIA_ASSET_CHUNK_STORAGE_TYPE,
				mediaContentDigestVersion: 1, mediaContentToken: 'media-content-bounded-read-fixture-0001',
				mediaChunkBytes: CHUNK_BYTES, mediaChunkCount: Math.ceil(bytes.byteLength / CHUNK_BYTES),
				sha256: createHash('sha256').update(bytes).digest('hex'),
				size: bytes.byteLength, mimeType: 'application/octet-stream',
			});
		},
		chunk(sourceId: string, index: number, bytes: Uint8Array, patch: Record<string, unknown> = {}) {
			indexedDB.seedRecord(name, 'mediaAssetChunks', {
				key: mediaAssetChunkKey(token(sourceId), index), sourceId, mediaChunkToken: token(sourceId), index,
				payloadEncoding: 'array-buffer-v1', payloadBytes: new Uint8Array(bytes).buffer,
				byteLength: bytes.byteLength, createdAt: 1, ...patch,
			});
		},
	};
}

function token(sourceId: string): string {
	return `retained-${sourceId}`;
}
