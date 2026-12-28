/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectStore } from '../src/common/editor/storage.js';
import { MEDIA_ASSET_STAGING_KIND_INDEX_NAME, MEDIA_ASSET_STAGING_LEASE_MS, MEDIA_ASSET_STAGING_STATE_KEY, MEDIA_ASSET_STAGING_STORE_NAME } from '../src/common/editor/storage/media-asset-staging-schema.ts';
import type { AudioSourceStageReceipt } from '../src/common/editor/storage/source-write-repository.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';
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

	test(`${backend} cannot reopen a receipt while a source still owns its published generation`, async () => {
		const files = new Map<string, Blob>();
		const indexedDB = backend === 'memory' ? null : createInstrumentedIndexedDB();
		const databaseName = uniqueName(`source-stage-published-${backend}`);
		const store = createProjectStore({
			indexedDB,
			memoryFallback: backend === 'memory', preferOpfs: backend === 'opfs',
			databaseName,
			opfsRoot: backend === 'opfs' ? createSourcePcmOpfsDirectory(files) : null,
		});
		try {
			const receipt = store.sourceRepository.createStageReceipt('published');
			const writer = await store.sourceRepository.beginOwnedStage(receipt);
			await writer.write([Float32Array.of(0.25)]);
			const published = await writer.commit();
			await assert.rejects(store.sourceRepository.beginOwnedStage(receipt), /staging lease|invalidated/iu);
			assert.equal((await store.readSourceChunk(receipt.sourceId, 0)).channels[0]?.[0], 0.25);
			const alias = { ...published, id: 'alias' };
			if (indexedDB) indexedDB.seedRecord(databaseName, 'sources', alias);
			else store.memory.sources.set(alias.id, alias);
			await store.deleteSource(receipt.sourceId);
			await assert.rejects(store.sourceRepository.beginOwnedStage(receipt), /staging lease|invalidated/iu);
			assert.equal((await store.readSourceChunk(alias.id, 0)).channels[0]?.[0], 0.25);
			assert.equal(files.size, backend === 'opfs' ? 1 : 0);
		} finally { await store.close(); }
	});

	test(`${backend} source stages expose exact restart-safe ownership receipts`, async () => {
		const files = new Map<string, Blob>();
		const store = createProjectStore({
			indexedDB: backend === 'memory' ? null : createInstrumentedIndexedDB(),
			memoryFallback: backend === 'memory',
			preferOpfs: backend === 'opfs',
			databaseName: uniqueName(`source-stage-${backend}`),
			opfsRoot: backend === 'opfs' ? createSourcePcmOpfsDirectory(files) : null,
		});
		const receipt = store.sourceRepository.createStageReceipt('cycle-source') as AudioSourceStageReceipt;
		assert.equal(Object.isFrozen(receipt), true);
		assert.equal(receipt.version, 1);
		assert.equal(receipt.sourceId, 'cycle-source');
		assert.match(receipt.sourceToken, /^cycle-source:pending:write-/u);
		assert.equal(files.size, 0, 'planning exact stage ownership has no storage side effect');
		const writer = await store.sourceRepository.beginOwnedStage(receipt, {
			sampleRate: 48_000, channelCount: 1, chunkFrames: 4,
		});
		assert.deepEqual(writer.stageReceipt, receipt);

		await writer.write([Float32Array.of(0.1, 0.2, 0.3, 0.4)]);
		assert.equal(files.size, backend === 'opfs' ? 1 : 0, 'the selected backend actually owns the staged body');
		assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
		assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true, 'restart cleanup is idempotent');
		assert.equal(await store.getSourceMetadata('cycle-source'), null);
		assert.equal(store.memory.sourceChunks.size, 0);
		assert.equal(files.size, 0);
		await writer.abort();
	});

	test(`${backend} discarding a source stage prevents its writer from publishing missing PCM`, async () => {
		const files = new Map<string, Blob>();
		const store = createProjectStore({
			indexedDB: backend === 'memory' ? null : createInstrumentedIndexedDB(),
			memoryFallback: backend === 'memory',
			preferOpfs: backend === 'opfs',
			databaseName: uniqueName(`source-stage-discard-${backend}`),
			opfsRoot: backend === 'opfs' ? createSourcePcmOpfsDirectory(files) : null,
		});
		const receipt = store.sourceRepository.createStageReceipt('discarded-source');
		const writer = await store.sourceRepository.beginOwnedStage(receipt, {
			sampleRate: 48_000, channelCount: 1, chunkFrames: 2,
		});
		try {
			await writer.write([Float32Array.of(0.25, 0.5)]);
			assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
			await assert.rejects(writer.commit(), /staging lease|invalidated/iu);
			assert.equal(await store.getSourceMetadata('discarded-source'), null);
			assert.equal(store.memory.sourceChunks.size, 0);
			assert.equal(files.size, 0);
		} finally {
			await writer.abort();
			await store.close();
		}
	});

	test(`${backend} a discarded receipt cannot reopen a source stage`, async () => {
		const store = createProjectStore({
			indexedDB: backend === 'memory' ? null : createInstrumentedIndexedDB(),
			memoryFallback: backend === 'memory',
			preferOpfs: false,
			databaseName: uniqueName(`source-stage-reopen-${backend}`),
		});
		try {
			const receipt = store.sourceRepository.createStageReceipt('revoked-source');
			assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
			await assert.rejects(
				store.sourceRepository.beginOwnedStage(receipt, { sampleRate: 48_000 }),
				/staging lease|invalidated/iu,
			);
			assert.equal(await store.getSourceMetadata('revoked-source'), null);
		} finally {
			await store.close();
		}
	});
}

test('concurrent source commit and stage discard leave one consistent winner', async () => {
	const store = createProjectStore({
		indexedDB: createInstrumentedIndexedDB(), memoryFallback: false, preferOpfs: false,
		databaseName: uniqueName('source-stage-commit-race'),
	});
	try {
		const receipt = store.sourceRepository.createStageReceipt('racing-source');
		const writer = await store.sourceRepository.beginOwnedStage(receipt, {
			sampleRate: 48_000, channelCount: 1, chunkFrames: 2,
		});
		await writer.write([Float32Array.of(0.25, 0.5)]);
		const [commit, discard] = await Promise.allSettled([
			writer.commit(), store.sourceRepository.discardStageIfCurrent(receipt),
		]);
		if (discard.status !== 'fulfilled') throw discard.reason;
		if (commit.status === 'fulfilled') {
			assert.equal(discard.value, false);
			assert.deepEqual(await store.getSourceMetadata('racing-source'), commit.value);
			assert.equal((await store.readSourceChunk('racing-source', 0))?.channels[0]?.[0], 0.25);
		} else {
			assert.match(String(commit.reason), /staging lease|invalidated/iu);
			assert.equal(discard.value, true);
			assert.equal(await store.getSourceMetadata('racing-source'), null);
		}
	} finally {
		await store.close();
	}
});

test('a stage receipt can never delete committed or replacement source ownership', async () => {
	const store = createProjectStore({
		indexedDB: null,
		preferOpfs: false,
		databaseName: uniqueName('source-stage-committed'),
	});
	const receipt = store.sourceRepository.createStageReceipt('cycle-source') as AudioSourceStageReceipt;
	const writer = await store.sourceRepository.beginOwnedStage(receipt, {
		sampleRate: 48_000, channelCount: 1, chunkFrames: 2,
	});
	await writer.write([Float32Array.of(0.25, 0.5)]);
	const committed = await writer.commit({}, { ifAbsent: true });

	assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), false);
	assert.deepEqual(await store.getSourceMetadata('cycle-source'), committed);
	assert.equal(store.memory.sourceChunks.size, 1);

	const forged = { ...receipt, sourceToken: 'foreign-source:pending:write-forged' };
	await assert.rejects(
		store.sourceRepository.discardStageIfCurrent(forged),
		/does not belong to sourceId/u,
	);
	assert.deepEqual(await store.getSourceMetadata('cycle-source'), committed);
});

test('opaque origins can stage memory PCM when shared Web Locks are unavailable', async (context) => {
	const origin = Object.getOwnPropertyDescriptor(globalThis, 'origin');
	Object.defineProperty(globalThis, 'origin', { configurable: true, value: 'null' });
	context.after(() => {
		if (origin) Object.defineProperty(globalThis, 'origin', origin);
		else Reflect.deleteProperty(globalThis, 'origin');
	});
	const request = context.mock.method(navigator.locks, 'request', () => {
		throw new DOMException('The opaque origin cannot access shared Web Locks.', 'SecurityError');
	});
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: uniqueName('opaque-source-stage') });
	context.after(async () => { await store.close(); });
	const receipt = store.sourceRepository.createStageReceipt('opaque');
	const writer = await store.sourceRepository.beginOwnedStage(receipt);
	await writer.write([Float32Array.of(0.25, -0.5)]);
	assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
	assert.equal(store.memory.sourceChunks.size, 0);
	assert.equal(request.mock.callCount(), 0);
	await writer.abort();
});

test('OPFS restart discard retains a refused removal and retries only the abandoned stage', async (context) => {
	const files = new Map<string, Blob>();
	const refusal = new DOMException('The staged file is temporarily busy.', 'NotAllowedError');
	let attempts = 0;
	const options = {
		indexedDB: createInstrumentedIndexedDB(), memoryFallback: false, preferOpfs: true,
		databaseName: uniqueName('source-stage-restart-retry'),
		opfsRoot: createSourcePcmOpfsDirectory(files, { beforeRemove(path) {
			if (path === blockedPath && ++attempts === 1) throw refusal;
		} }),
	};
	const original = createProjectStore(options);
	context.after(async () => { await original.close(); });
	const receipt = original.sourceRepository.createStageReceipt('recorded-source');
	const interrupted = await original.sourceRepository.beginOwnedStage(receipt, { sampleRate: 48_000 });
	await interrupted.write([Float32Array.of(0.25, -0.5)]);
	assert.equal(files.size, 1);
	const blockedPath = [...files.keys()][0];
	assert.ok(blockedPath);
	await original.close();

	const recovered = createProjectStore(options);
	context.after(async () => { await recovered.close(); });
	await assert.rejects(recovered.sourceRepository.discardStageIfCurrent(receipt), error => error === refusal);
	assert.equal(files.has(blockedPath), true);
	await assert.rejects(recovered.sourceRepository.beginOwnedStage(receipt), /staging lease|invalidated/iu);
	const replacement = await recovered.beginSourceWrite(receipt.sourceId, { sampleRate: 48_000 });
	await replacement.write([Float32Array.of(-0.25, 0.5)]);
	const published = await replacement.commit();

	assert.equal(await recovered.sourceRepository.discardStageIfCurrent(receipt), true);
	assert.equal(await recovered.sourceRepository.discardStageIfCurrent(receipt), true);
	assert.deepEqual([...files.keys()], [published.path]);
	assert.ok(options.indexedDB.records(options.databaseName, MEDIA_ASSET_STAGING_STORE_NAME)
		.every(({ path }) => path !== blockedPath));
	assert.equal(attempts, 2);
	assert.equal((await recovered.readSourceChunk(receipt.sourceId, 0))?.channels[0]?.[0], -0.25);
});

test('a same-name legacy path is outside an unadmitted receipt’s ownership', async (context) => {
	const files = new Map<string, Blob>();
	const body = new Blob(['another stage’s data']);
	files.set('sound-a-pending-write-owned.scpcm', body);
	const store = createProjectStore({
		indexedDB: createInstrumentedIndexedDB(), memoryFallback: false, preferOpfs: true,
		databaseName: uniqueName('source-stage-path-collision'), opfsRoot: createSourcePcmOpfsDirectory(files),
	});
	context.after(async () => { await store.close(); });
	const receipt = { version: 1, sourceId: 'sound:a', sourceToken: 'sound:a:pending:write-owned' } as const;
	assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
	assert.equal(files.get('sound-a-pending-write-owned.scpcm'), body);
});

test('a duplicate source receipt is refused before a second OPFS file is opened', async (context) => {
	const files = new Map<string, Blob>();
	let opened = 0;
	const store = createProjectStore({
		indexedDB: createInstrumentedIndexedDB(), memoryFallback: false, preferOpfs: true,
		databaseName: uniqueName('source-stage-duplicate'),
		opfsRoot: createSourcePcmOpfsDirectory(files, { beforeOpen() { opened++; } }),
	});
	context.after(async () => { await store.close(); });
	const receipt = store.sourceRepository.createStageReceipt('once');
	const writer = await store.sourceRepository.beginOwnedStage(receipt);
	context.after(async () => { await writer.abort(); });
	assert.equal(opened, 1);
	await assert.rejects(store.sourceRepository.beginOwnedStage(receipt), /already has an active staging lease/u);
	assert.equal(opened, 1);
});

test('the public source writer joins repeated abort calls and retries a refused OPFS unlink', async (context) => {
	const files = new Map<string, Blob>();
	const refusal = new DOMException('The staged file is temporarily busy.', 'NotAllowedError');
	let attempts = 0;
	const store = createProjectStore({
		indexedDB: createInstrumentedIndexedDB(), memoryFallback: false, preferOpfs: true,
		databaseName: uniqueName('source-stage-public-abort'),
		opfsRoot: createSourcePcmOpfsDirectory(files, { beforeRemove() { if (++attempts === 1) throw refusal; } }),
	});
	context.after(async () => { await store.close(); });
	const writer = await store.beginSourceWrite('retry');
	await assert.rejects(writer.abort(), error => error === refusal);
	assert.equal(files.size, 1);
	const aborted = writer.abort();
	assert.equal(writer.abort(), aborted);
	await aborted;
	assert.equal(files.size, 0);
	assert.equal(attempts, 2);
});

test('failed OPFS admission retains the pathname if its own rollback fails', async (context) => {
	const files = new Map<string, Blob>();
	const options = {
		indexedDB: createInstrumentedIndexedDB(), memoryFallback: false, preferOpfs: true,
		databaseName: uniqueName('source-stage-open-failure'),
		opfsRoot: createSourcePcmOpfsDirectory(files, {
			beforeOpen() { throw new DOMException('Writer open failed.', 'NotAllowedError'); },
			beforeRemove() {
				if (refuseRemoval) throw new DOMException('Removal failed.', 'NotAllowedError');
			},
		}),
	};
	let refuseRemoval = true;
	const store = createProjectStore(options);
	context.after(async () => { await store.close(); });
	const receipt = store.sourceRepository.createStageReceipt('interrupted-open');
	await assert.rejects(store.sourceRepository.beginOwnedStage(receipt), { name: 'BrowserFileStorageError' });
	assert.equal(files.size, 1);
	await assert.rejects(store.sourceRepository.discardStageIfCurrent(receipt), { name: 'NotAllowedError' });
	refuseRemoval = false;
	assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
	assert.equal(files.size, 0);
});

test('revoking a source stage while encoding prevents a later IndexedDB chunk write', async (context) => {
	const encoding = deferred<void>();
	const resume = deferred<void>();
	const indexedDB = createInstrumentedIndexedDB();
	const databaseName = uniqueName('source-stage-encode-revocation');
	const store = createProjectStore({
		indexedDB, databaseName, memoryFallback: false, preferOpfs: false,
		pcmCodec: {
			async encode() {
				encoding.resolve();
				await resume.promise;
				throw new Error('Use the raw PCM fallback.');
			},
			async decode() { throw new Error('Unexpected decoding.'); },
		},
	});
	context.after(async () => { await store.close(); });
	const receipt = store.sourceRepository.createStageReceipt('encoding');
	const writer = await store.sourceRepository.beginOwnedStage(receipt);
	const writing = writer.write([new Float32Array(65_536).fill(0.25)]);
	const refused = assert.rejects(writing, /staging lease|invalidated/iu);
	await encoding.promise;
	try {
		assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
	} finally {
		resume.resolve();
		await refused;
	}
	assert.deepEqual(indexedDB.records(databaseName, 'sourceChunks'), []);
});

test('a concurrent discard waits for OPFS admission before verifying the body is absent', async (context) => {
	const files = new Map<string, Blob>();
	const indexedDB = createInstrumentedIndexedDB();
	const databaseName = uniqueName('source-stage-admission-race');
	const entering = deferred<string>();
	const resume = deferred<void>();
	const options = {
		indexedDB, databaseName, memoryFallback: false, preferOpfs: true,
		opfsRoot: createSourcePcmOpfsDirectory(files, { async beforeCreate(path) {
			entering.resolve(path);
			await resume.promise;
		} }),
	};
	const original = createProjectStore(options);
	const recovery = createProjectStore(options);
	context.after(async () => { await original.close(); await recovery.close(); });
	const receipt = original.sourceRepository.createStageReceipt('opening');
	const beginning = original.sourceRepository.beginOwnedStage(receipt);
	const path = await entering.promise;
	const cleanup = recovery.sourceRepository.discardStageIfCurrent(receipt);
	try {
		assert.equal(await remainsPending(cleanup), true);
		assert.equal(files.size, 0);
		const leases = indexedDB.records(databaseName, MEDIA_ASSET_STAGING_STORE_NAME) as { path?: string }[];
		assert.ok(leases.some(lease => lease.path === path));
	} finally {
		resume.resolve();
	}
	const writer = await beginning;
	assert.equal(await cleanup, true);
	assert.equal(files.size, 0);
	await writer.abort();
});

test('restart discards a legacy OPFS lease using the persisted pathname', async (context) => {
	const files = new Map<string, Blob>();
	const databaseName = uniqueName('source-stage-legacy');
	const indexedDB = createInstrumentedIndexedDB();
	const store = createProjectStore({
		indexedDB, databaseName, memoryFallback: false, preferOpfs: true, opfsRoot: createSourcePcmOpfsDirectory(files),
	});
	context.after(async () => { await store.close(); });
	const receipt = { version: 1, sourceId: 'old', sourceToken: 'old:pending:write-legacy' } as const;
	assert.equal(await store.getSourceMetadata(receipt.sourceId), null);
	const path = 'old-pending-write-legacy.scpcm';
	const generation = 'legacy-maintenance';
	const now = Date.now();
	files.set(path, new Blob(['legacy OPFS stage']));
	indexedDB.seedRecord(databaseName, MEDIA_ASSET_STAGING_STORE_NAME, {
		key: MEDIA_ASSET_STAGING_STATE_KEY, kind: 'state', generation,
	});
	indexedDB.seedRecord(databaseName, MEDIA_ASSET_STAGING_STORE_NAME, {
		key: 'lease:legacy', kind: 'lease', leaseId: 'legacy', generation, sourceId: receipt.sourceToken,
		path, createdAt: now - 100, updatedAt: now - 100, expiresAt: now - 1,
	});
	assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
	assert.equal(files.size, 0);
	assert.equal(indexedDB.recordCount(databaseName, MEDIA_ASSET_STAGING_STORE_NAME), 2);
});

test('IndexedDB source staging scans lease rows without reading accumulated revocations', async (context) => {
	const indexedDB = createInstrumentedIndexedDB();
	const databaseName = uniqueName('source-stage-index');
	const store = createProjectStore({ indexedDB, databaseName, memoryFallback: false, preferOpfs: false });
	context.after(async () => { await store.close(); });
	assert.equal(await store.getSourceMetadata('retained'), null);
	for (let index = 0; index < 128; index++) {
		const sourceId = `retired-source:pending:write-${String(index)}`;
		indexedDB.seedRecord(databaseName, MEDIA_ASSET_STAGING_STORE_NAME, {
			key: `source-stage-revoked:${sourceId}`, sourceId, kind: 'source-stage-revocation',
		});
	}
	const offset = indexedDB.stats.getAllRequests.length;
	const receipt = store.sourceRepository.createStageReceipt('retained');
	const writer = await store.sourceRepository.beginOwnedStage(receipt);
	await writer.write([Float32Array.of(0.25)]);
	await store.cleanupTemporaryAssets({ maximumAgeMs: 0 });
	assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), true);
	await writer.abort();
	const requests: readonly { readonly store: string; readonly index: string | null; readonly query: unknown }[] = indexedDB.stats.getAllRequests;
	const scans = requests.slice(offset).filter(scan => scan.store === MEDIA_ASSET_STAGING_STORE_NAME);
	assert.ok(scans.length >= 3);
	assert.ok(scans.every(scan => scan.index === MEDIA_ASSET_STAGING_KIND_INDEX_NAME && scan.query === 'lease'));
});

function uniqueName(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
