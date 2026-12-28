/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectStore } from '../src/common/editor/storage.js';
import { MEDIA_ASSET_STAGING_STORE_NAME } from '../src/common/editor/storage/media-asset-staging-schema.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

for (const backend of ['memory', 'indexeddb'] as const) {
	test(`${backend} temporary cleanup preserves chunks in a live copy-on-write stage`, async () => {
		const fixture = await overlayStore(backend);
		const { author, cleanup, indexedDB, databaseName } = fixture;
		const entered = deferred<void>(), resume = deferred<void>();
		const publishing = author.writeDerivedSource('overlay', 'base', (async function* () {
			yield { index: 0, channels: [Float32Array.of(0.75, -1)] };
			entered.resolve();
			await resume.promise;
		})());
		try {
			await entered.promise;
			if (indexedDB) {
				const chunk = indexedDB.records(databaseName, 'sourceChunks').find(row => String(row.sourceToken).startsWith('overlay:cow:'));
				assert.ok(chunk);
				indexedDB.seedRecord(databaseName, 'sourceChunks', { ...chunk, createdAt: 0 });
			} else {
				for (const row of author.memory.sourceChunks.values()) {
					const chunk = row as { sourceToken: string; createdAt: number };
					if (chunk.sourceToken.startsWith('overlay:cow:')) chunk.createdAt = 0;
				}
			}
			await cleanup.cleanupTemporaryAssets({ maximumAgeMs: 0 });
			resume.resolve();
			const published = await publishing;
			assert.equal(published.overrideChunkCount, 1);
			const chunk = await cleanup.readSourceChunk('overlay', 0);
			assert.deepEqual(chunk?.channels[0], Float32Array.of(0.75, -1));
			assert.equal(fixture.stages().length, 0, 'publication consumes its lease');
		} finally {
			resume.resolve();
			await publishing.catch(() => undefined);
			await fixture.close();
		}
	});

	test(`${backend} copy-on-write publication refuses an invalidated stage`, async () => {
		const fixture = await overlayStore(backend);
		const { author, cleanup, indexedDB, databaseName } = fixture;
		const entered = deferred<void>(), resume = deferred<void>();
		const publishing = author.writeDerivedSource('overlay', 'base', (async function* () {
			yield { index: 0, channels: [Float32Array.of(0.75, -1)] };
			entered.resolve();
			await resume.promise;
		})());
		try {
			await entered.promise;
			const stage = fixture.stages()[0];
			assert.ok(stage);
			if (indexedDB) indexedDB.seedRecord(databaseName, MEDIA_ASSET_STAGING_STORE_NAME, { ...stage, expiresAt: 0 });
			else author.memory.mediaAssetStaging.set(stage.key, { ...stage, expiresAt: 0 });
			await cleanup.cleanupTemporaryAssets({ maximumAgeMs: 0 });
			const refused = assert.rejects(publishing, /staging lease|invalidated/iu);
			resume.resolve();
			await refused;
			assert.equal(await author.getSourceMetadata('overlay'), null);
			assert.equal(fixture.stages().length, 0);
		} finally {
			resume.resolve();
			await publishing.catch(() => undefined);
			await fixture.close();
		}
	});
}

test('a failed IndexedDB lease consumption rolls back copy-on-write metadata and retires staged PCM', async () => {
	const fixture = await overlayStore('indexeddb');
	const { indexedDB, databaseName, author } = fixture;
	assert.ok(indexedDB);
	const failure = new Error('Failed to consume the overlay lease.');
	try {
		const pending = author.writeDerivedSource('overlay', 'base', (async function* () {
			yield { index: 0, channels: [Float32Array.of(0.75, -1)] };
			indexedDB.failNextDeleteForStore(MEDIA_ASSET_STAGING_STORE_NAME, failure);
		})());
		await assert.rejects(pending, error => error === failure);
		assert.equal(await author.getSourceMetadata('overlay'), null);
		assert.equal(fixture.stages().length, 0);
		assert.equal(indexedDB.records(databaseName, 'sourceChunks').length, 1);
	} finally { await fixture.close(); }
});

test('copy-on-write captures replacement PCM before an editor can reuse the input planes', async () => {
	const fixture = await overlayStore('memory');
	try {
		const replacement = Float32Array.of(0.75, -1);
		const write = fixture.author.writeDerivedSource('overlay', 'base', [{ index: 0, channels: [replacement] }]);
		replacement.fill(0);
		await write;
		assert.deepEqual((await fixture.author.readSourceChunk('overlay', 0))?.channels[0], Float32Array.of(0.75, -1));
	} finally { await fixture.close(); }
});

test('derived publication captures metadata before yielding to asynchronous admission', async () => {
	const fixture = await overlayStore('memory');
	try {
		const metadata = { name: 'Kept name', sampleRate: 48_000 };
		const write = fixture.author.writeDerivedSource('overlay', 'base', [{ index: 0, channels: [Float32Array.of(0.75, -1)] }], metadata);
		metadata.name = 'Changed outside storage';
		metadata.sampleRate = 44_100;
		assert.equal((await write).name, 'Kept name');
	} finally { await fixture.close(); }
});

test('a managed source writer captures metadata before starting storage admission', async () => {
	const fixture = await overlayStore('memory');
	try {
		const metadata = { sampleRate: 48_000, name: 'Captured', labels: ['Left'] };
		const opening = fixture.author.beginSourceWrite('captured', metadata);
		metadata.sampleRate = 44_100;
		metadata.name = 'Changed outside storage';
		metadata.labels[0] = 'Right';
		const writer = await opening;
		await writer.write([Float32Array.of(0.25)]);
		const result = await writer.commit();
		assert.equal(result.sampleRate, 48_000);
		assert.equal(result.name, 'Captured');
		assert.deepEqual(result.labels, ['Left']);
	} finally { await fixture.close(); }
});

test('sample-block publication captures backing windows before reading the backing source', async () => {
	const fixture = await overlayStore('memory');
	try {
		const block = { start: 0, frameCount: 2, poolStartFrame: 0 as number | null };
		const write = fixture.author.writeSampleBlockSource('sequence', 'base', [[block]], {
			frameCount: 2, sampleRate: 48_000, channelCount: 1, chunkFrames: 2,
		});
		block.poolStartFrame = null;
		await write;
		assert.deepEqual((await fixture.author.readSourceChunk('sequence', 0))?.channels[0], Float32Array.of(0.25, -0.5));
	} finally { await fixture.close(); }
});

async function overlayStore(backend: 'memory' | 'indexeddb') {
	const indexedDB = backend === 'indexeddb' ? createInstrumentedIndexedDB() : null;
	const databaseName = `overlay-stage-${crypto.randomUUID()}`;
	const options = { indexedDB, databaseName, memoryFallback: !indexedDB, preferOpfs: false };
	const author = createProjectStore(options), cleanup = createProjectStore(options);
	const writer = await author.beginSourceWrite('base', { sampleRate: 48_000, chunkFrames: 2 });
	await writer.write([Float32Array.of(0.25, -0.5)]);
	await writer.commit();
	return {
		author, cleanup, indexedDB, databaseName,
		stages: () => (indexedDB?.records(databaseName, MEDIA_ASSET_STAGING_STORE_NAME)
			?? [...author.memory.mediaAssetStaging.values()]).filter(row => row.kind === 'lease'),
		async close() { await Promise.all([author.close(), cleanup.close()]); },
	};
}
