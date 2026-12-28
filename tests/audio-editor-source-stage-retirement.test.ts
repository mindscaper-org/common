/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectStore } from '../src/common/editor/storage.js';
import { MEDIA_ASSET_STAGING_LEASE_MS } from '../src/common/editor/storage/media-asset-staging-schema.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { createSourcePcmOpfsDirectory } from './helpers/source-pcm-opfs-directory.ts';

test('OPFS PCM staging refuses an untrackable writer before creating its file', async () => {
	const files = new Map<string, Blob>();
	const store = createProjectStore({
		indexedDB: createInstrumentedIndexedDB(), preferOpfs: true,
		databaseName: uniqueName('source-stage-inventory'), opfsRoot: createSourcePcmOpfsDirectory(files),
	});
	const writers: Awaited<ReturnType<typeof store.sourceRepository.beginOwnedStage>>[] = [];
	try {
		const published = await store.beginSourceWrite('published-inventory');
		await published.write([Float32Array.of(0.125)]);
		await published.commit();
		for (let index = 0; index < 64; index++) {
			const receipt = store.sourceRepository.createStageReceipt(`staged-${index}`);
			writers.push(await store.sourceRepository.beginOwnedStage(receipt));
		}
		const overflow = store.sourceRepository.createStageReceipt('staging-overflow');
		await assert.rejects(async () => {
			writers.push(await store.sourceRepository.beginOwnedStage(overflow));
		}, /64-entry inventory/u);
		await assert.rejects(store.deleteSource('published-inventory'), /64-entry inventory/u);
		assert.equal((await store.readSourceChunk('published-inventory', 0)).channels[0]?.[0], 0.125);
		assert.equal(files.size, 65);
		await writers.pop()?.abort();
		await store.deleteSource('published-inventory');
		writers.push(await store.sourceRepository.beginOwnedStage(overflow));
		assert.equal(files.size, 64);
	} finally {
		await Promise.all(writers.map(writer => writer.abort()));
		await store.close();
	}
});

for (const persist of [false, true]) test(`an expired PCM writer cannot erase its successor's staged chunks (${persist ? 'IndexedDB' : 'memory'})`, async (context) => {
	let now = Date.now();
	context.mock.method(Date, 'now', () => now);
	const store = createProjectStore({
		indexedDB: persist ? createInstrumentedIndexedDB() : null,
		preferOpfs: false,
		databaseName: uniqueName('source-stage-expired-abort'),
	});
	try {
		const receipt = store.sourceRepository.createStageReceipt('recorded');
		const expired = await store.sourceRepository.beginOwnedStage(receipt);
		await expired.write([Float32Array.of(0.25)]);
		now += MEDIA_ASSET_STAGING_LEASE_MS + 1;
		const successor = await store.sourceRepository.beginOwnedStage(receipt);
		await successor.write([Float32Array.of(0.875)]);
		await expired.abort();
		await successor.commit();
		assert.equal((await store.readSourceChunk(receipt.sourceId, 0)).channels[0]?.[0], 0.875);
	} finally { await store.close(); }
});

for (const persist of [false, true]) test(`reopening an expired PCM stage starts without its old chunk tail (${persist ? 'IndexedDB' : 'memory'})`, async (context) => {
	let now = Date.now();
	context.mock.method(Date, 'now', () => now);
	const store = createProjectStore({
		indexedDB: persist ? createInstrumentedIndexedDB() : null,
		preferOpfs: false,
		databaseName: uniqueName('source-stage-expired-tail'),
	});
	try {
		const receipt = store.sourceRepository.createStageReceipt('recorded');
		const expired = await store.sourceRepository.beginOwnedStage(receipt);
		await expired.write([Float32Array.of(0.25)]);
		await expired.write([Float32Array.of(-0.5)]);
		now += MEDIA_ASSET_STAGING_LEASE_MS + 1;
		const successor = await store.sourceRepository.beginOwnedStage(receipt);
		await successor.write([Float32Array.of(0.875)]);
		await successor.commit();
		const samples: number[] = [];
		for await (const chunk of store.readSourceChunks(receipt.sourceId)) samples.push(...chunk.channels[0]);
		assert.deepEqual(samples, [0.875]);
	} finally { await store.close(); }
});

for (const backend of ['memory', 'indexeddb', 'opfs'] as const) {
	test(`${backend} abort retires the stage receipt after reclaiming its body`, async () => {
		const files = new Map<string, Blob>();
		const store = createProjectStore({
			indexedDB: backend === 'memory' ? null : createInstrumentedIndexedDB(),
			memoryFallback: backend === 'memory', preferOpfs: backend === 'opfs',
			databaseName: uniqueName(`source-stage-abort-retirement-${backend}`),
			opfsRoot: backend === 'opfs' ? createSourcePcmOpfsDirectory(files) : null,
		});
		try {
			const receipt = store.sourceRepository.createStageReceipt('cancelled');
			const writer = await store.sourceRepository.beginOwnedStage(receipt);
			await writer.write([Float32Array.of(0.5)]);
			await writer.abort();
			await assert.rejects(store.sourceRepository.beginOwnedStage(receipt), /staging lease|invalidated/iu);
			assert.equal(files.size, 0);
		} finally { await store.close(); }
	});

	test(`${backend} clearing local data keeps previously revoked receipts closed`, async () => {
		const store = createProjectStore({
			indexedDB: backend === 'memory' ? null : createInstrumentedIndexedDB(),
			memoryFallback: backend === 'memory', preferOpfs: false,
			databaseName: uniqueName(`source-stage-clear-revocation-${backend}`),
		});
		try {
			const receipt = store.sourceRepository.createStageReceipt('revoked');
			assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
			await store.clear();
			await assert.rejects(store.sourceRepository.beginOwnedStage(receipt), /staging lease|invalidated/iu);
			const replacement = await store.beginSourceWrite(receipt.sourceId);
			await replacement.write([Float32Array.of(0.75)]);
			await replacement.commit();
			assert.equal((await store.readSourceChunk(receipt.sourceId, 0)).channels[0]?.[0], 0.75);
		} finally { await store.close(); }
	});

	test(`${backend} a completed source receipt stays retired after its published generation is deleted`, async () => {
		const files = new Map<string, Blob>();
		const options = {
			indexedDB: backend === 'memory' ? null : createInstrumentedIndexedDB(),
			memoryFallback: backend === 'memory', preferOpfs: backend === 'opfs',
			databaseName: uniqueName(`source-stage-retired-${backend}`),
			opfsRoot: backend === 'opfs' ? createSourcePcmOpfsDirectory(files) : null,
		};
		const first = createProjectStore(options);
		const receipt = first.sourceRepository.createStageReceipt('completed');
		try {
			const writer = await first.sourceRepository.beginOwnedStage(receipt);
			await writer.write([Float32Array.of(0.25)]);
			await writer.commit();
			await first.deleteSource(receipt.sourceId);
		} finally { await first.close(); }
		const reopened = createProjectStore(options);
		try {
			await assert.rejects(reopened.sourceRepository.beginOwnedStage(receipt), /staging lease|invalidated/iu);
			assert.equal(await reopened.getSourceMetadata(receipt.sourceId), null);
		} finally { await reopened.close(); }
	});
}

function uniqueName(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
