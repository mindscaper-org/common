/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectStore } from '../src/common/editor/storage.js';
import { MediaAssetStagingLease } from '../src/common/editor/storage/media-asset-staging-repository.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME } from '../src/common/editor/storage/media-asset-staging-schema.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { InstrumentedKeyRange } from './helpers/instrumented-indexeddb-keys.ts';
import { createSourcePcmOpfsDirectory } from './helpers/source-pcm-opfs-directory.ts';
import { compositionFixture, createComposition, request } from './helpers/take-cycle-repository-fixture.ts';

test('a refused published-source unlink leaves restart-safe cleanup for the old receipt', async () => {
	const fixture = opfsFixture();
	const original = createProjectStore(fixture.options);
	try {
		const receipt = original.sourceRepository.createStageReceipt('recorded');
		const writer = await original.sourceRepository.beginOwnedStage(receipt);
		await writer.write([Float32Array.of(0.25, -0.5)]);
		const old = await writer.commit();
		assert.ok(old.path);
		fixture.refuseNext(old.path);
		await assert.rejects(original.sourceRepository.discardIfCurrent(old), error => error === fixture.refusal);
		assert.equal(await original.getSourceMetadata('recorded'), null);
		assert.ok(fixture.files.has(old.path));
		assert.ok(fixture.options.indexedDB.records(fixture.options.databaseName, MEDIA_ASSET_STAGING_STORE_NAME)
			.some(row => row.path === old.path && row.sourceId === receipt.sourceToken));
		await original.close();

		const resumed = createProjectStore(fixture.options);
		try {
			const replacement = await resumed.beginSourceWrite('recorded');
			await replacement.write([Float32Array.of(-0.25, 0.5)]);
			const published = await replacement.commit();
			assert.equal(await resumed.sourceRepository.discardStageIfCurrent(receipt), true);
			assert.equal(await resumed.sourceRepository.discardStageIfCurrent(receipt), true);
			assert.deepEqual([...fixture.files.keys()], [published.path]);
			assert.deepEqual((await resumed.readSourceChunk('recorded', 0))?.channels[0], Float32Array.of(-0.25, 0.5));
		} finally { await resumed.close(); }
	} finally { await original.close(); }
});

test('published-source discard can retry its exact generation without a stage caller', async () => {
	const fixture = opfsFixture();
	const store = createProjectStore(fixture.options);
	try {
		const writer = await store.beginSourceWrite('retry');
		await writer.write([Float32Array.of(0.25)]);
		const source = await writer.commit();
		assert.ok(source.path);
		fixture.refuseNext(source.path);
		await assert.rejects(store.sourceRepository.discardIfCurrent(source), error => error === fixture.refusal);
		assert.equal(await store.sourceRepository.discardIfCurrent(source), true);
		assert.equal(await store.sourceRepository.discardIfCurrent(source), false);
		assert.equal(fixture.files.size, 0);
	} finally { await store.close(); }
});

test('discarding one legacy PCM reference keeps an OPFS body owned by a different source', async () => {
	const fixture = opfsFixture();
	const store = createProjectStore(fixture.options);
	try {
		const writer = await store.beginSourceWrite('first');
		await writer.write([Float32Array.of(0.5)]);
		const source = await writer.commit();
		const other = { ...source, id: 'also-owned', sourceToken: 'legacy-other' };
		fixture.options.indexedDB.seedRecord(fixture.options.databaseName, 'sources', other);
		assert.equal(await store.sourceRepository.discardIfCurrent(source), true);
		assert.equal(await store.getSourceMetadata('first'), null);
		assert.equal((await store.readSourceChunk(other.id, 0))?.channels[0]?.[0], 0.5);
		assert.equal(fixture.files.size, 1);
	} finally { await store.close(); }
});

test('discard keeps published IndexedDB metadata when removing its chunks fails', async () => {
	const indexedDB = createInstrumentedIndexedDB();
	const databaseName = `published-chunk-discard-${crypto.randomUUID()}`;
	const store = createProjectStore({ indexedDB, databaseName, memoryFallback: false, preferOpfs: false });
	try {
		const writer = await store.beginSourceWrite('persistent');
		await writer.write([Float32Array.of(0.25)]);
		const source = await writer.commit();
		const refusal = new Error('Chunk removal refused.');
		indexedDB.failNextDeleteForStore('sourceChunks', refusal);
		await assert.rejects(store.sourceRepository.discardIfCurrent(source), error => error === refusal);
		assert.equal((await store.getSourceMetadata('persistent'))?.sourceToken, source.sourceToken);
		assert.equal((await store.readSourceChunk('persistent', 0))?.channels[0]?.[0], 0.25);
		assert.equal(await store.sourceRepository.discardIfCurrent(source), true);
		assert.deepEqual(indexedDB.records(databaseName, 'sourceChunks'), []);
	} finally { await store.close(); }
});

test('stage replay cannot remove a published PCM token still referenced by a different source id', async () => {
	const indexedDB = createInstrumentedIndexedDB();
	const databaseName = `published-token-alias-${crypto.randomUUID()}`;
	const store = createProjectStore({ indexedDB, databaseName, memoryFallback: false, preferOpfs: false });
	try {
		const receipt = store.sourceRepository.createStageReceipt('original');
		const writer = await store.sourceRepository.beginOwnedStage(receipt);
		await writer.write([Float32Array.of(0.25)]);
		const source = await writer.commit();
		indexedDB.seedRecord(databaseName, 'sources', { ...source, id: 'continued' });
		assert.equal(await store.sourceRepository.discardIfCurrent(source), true);
		assert.equal(await store.getSourceMetadata('original'), null);
		assert.equal(await store.sourceRepository.discardStageIfCurrent(receipt), false);
		assert.equal((await store.readSourceChunk('continued', 0))?.channels[0]?.[0], 0.25);
	} finally { await store.close(); }
});

for (const backend of ['memory', 'indexeddb'] as const) {
	for (const storage of ['chunks', 'opfs'] as const) {
		for (const action of ['delete', 'prune', 'replace'] as const) test(`${backend} ${action} retires old ${storage} PCM without erasing its alias`, async () => {
			const fixture = opfsFixture();
			const { databaseName, indexedDB } = fixture.options;
			const store = createProjectStore({
				...fixture.options, indexedDB: backend === 'indexeddb' ? indexedDB : null,
				memoryFallback: backend === 'memory', preferOpfs: storage === 'opfs',
			});
			try {
				const writer = await store.beginSourceWrite('source');
				await writer.write([Float32Array.of(0.5)]);
				const source = await writer.commit();
				assert.equal(Boolean(source.path), storage === 'opfs');
				const alias = { ...source, id: 'alias' };
				if (backend === 'indexeddb') indexedDB.seedRecord(databaseName, 'sources', alias);
				else getMemoryDatabase(databaseName).sources.set(alias.id, alias);
				if (action === 'prune') {
					const result = await store.pruneUnreferencedSources({ protectedSourceIds: ['alias'], minimumAgeMs: 0, now: Date.now() + 2 * 86_400_000 });
					assert.deepEqual(result.deletedSourceIds, ['source']);
				} else {
					if (action === 'replace') {
						assert.ok(source.sourceToken);
						const replacement = await store.beginSourceWrite('source');
						await replacement.write([Float32Array.of(0.75)]);
						await replacement.commit({}, { ifAbsent: false, expectedSourceToken: source.sourceToken });
						assert.equal((await store.readSourceChunk('source', 0)).channels[0]?.[0], 0.75);
					}
					await store.deleteSource('source');
				}
				assert.equal(await store.getSourceMetadata('source'), null);
				assert.equal((await store.readSourceChunk(alias.id, 0)).channels[0]?.[0], 0.5);
				await store.deleteSource(alias.id);
				assert.equal(fixture.files.size, 0);
				const chunks = backend === 'indexeddb' ? indexedDB.records(databaseName, 'sourceChunks') : [...getMemoryDatabase(databaseName).sourceChunks.values()];
				assert.deepEqual(chunks, []);
			} finally { await store.close(); }
		});
	}
}

test('ordinary deletion can replay a refused OPFS removal under the publication receipt', async () => {
	const fixture = opfsFixture();
	const original = createProjectStore(fixture.options);
	const receipt = original.sourceRepository.createStageReceipt('recorded');
	const writer = await original.sourceRepository.beginOwnedStage(receipt);
	await writer.write([Float32Array.of(0.25)]);
	const source = await writer.commit();
	assert.ok(source.path);
	try {
		fixture.refuseNext(source.path);
		await assert.rejects(original.deleteSource('recorded'), (error: unknown) => (
			error instanceof AggregateError && error.errors.includes(fixture.refusal)
		));
		assert.equal(await original.getSourceMetadata('recorded'), null);
		assert.ok(fixture.files.has(source.path));
	} finally { await original.close(); }
	const reopened = createProjectStore(fixture.options);
	try {
		assert.equal(await reopened.sourceRepository.discardStageIfCurrent(receipt), true);
		assert.equal(fixture.files.has(source.path), false);
	} finally { await reopened.close(); }
});

for (const scenario of ['after reopening storage', 'with a published replacement', 'with a legacy retirement row'] as const) {
	test(`ordinary deletion resumes a failed unlink by source ID ${scenario}`, async () => {
		const fixture = opfsFixture();
		const original = createProjectStore(fixture.options);
		let path: string;
		try {
			const writer = await original.beginSourceWrite('recorded');
			await writer.write([Float32Array.of(0.25)]);
			const source = await writer.commit();
			assert.ok(source.path);
			path = source.path;
			fixture.refuseNext(path);
			await assert.rejects(original.deleteSource('recorded'), AggregateError);
			if (scenario === 'with a legacy retirement row') {
				const { indexedDB, databaseName } = fixture.options;
				const row = indexedDB.records(databaseName, MEDIA_ASSET_STAGING_STORE_NAME).find(row => row.path === path);
				assert.ok(row);
				const legacy = { ...row };
				delete legacy.retiredSourceId;
				indexedDB.seedRecord(databaseName, MEDIA_ASSET_STAGING_STORE_NAME, legacy);
			}
		} finally { await original.close(); }
		const reopened = createProjectStore(fixture.options);
		try {
			let replacementPath: string | null = null;
			if (scenario === 'with a published replacement') {
				const writer = await reopened.beginSourceWrite('recorded');
				await writer.write([Float32Array.of(0.875)]);
				const replacement = await writer.commit();
				assert.ok(replacement.path);
				replacementPath = replacement.path;
			}
			await reopened.deleteSource('recorded');
			assert.equal(fixture.files.has(path), false);
			if (replacementPath) {
				assert.equal((await reopened.getSourceMetadata('recorded'))?.path, replacementPath);
				assert.equal((await reopened.readSourceChunk('recorded', 0)).channels[0]?.[0], 0.875);
				await reopened.deleteSource('recorded');
			}
			assert.equal(fixture.files.size, 0);
		} finally { await reopened.close(); }
	});
}

test('concurrent exact discards unlink the last aliased OPFS body', async () => {
	const fixture = opfsFixture();
	const store = createProjectStore(fixture.options);
	try {
		const writer = await store.beginSourceWrite('source');
		await writer.write([Float32Array.of(0.5)]);
		const source = await writer.commit();
		const alias = { ...source, id: 'alias', sourceToken: 'legacy-alias' };
		fixture.options.indexedDB.seedRecord(fixture.options.databaseName, 'sources', alias);
		assert.deepEqual(await Promise.all([
			store.sourceRepository.discardIfCurrent(source), store.sourceRepository.discardIfCurrent(alias),
		]), [true, true]);
		assert.equal(fixture.files.size, 0);
	} finally { await store.close(); }
});

test('a concurrent deletion retry cannot unlink a body after its inspected lease was consumed', async (context) => {
	const fixture = opfsFixture();
	const store = createProjectStore(fixture.options);
	try {
		const writer = await store.beginSourceWrite('source');
		await writer.write([Float32Array.of(0.25)]);
		const source = await writer.commit();
		assert.ok(source.path);
		fixture.refuseNext(source.path);
		await assert.rejects(store.deleteSource('source'), AggregateError);
		const firstCaptured = deferred<void>();
		const secondCaptured = deferred<void>();
		const finishFirst = deferred<void>();
		const finishSecond = deferred<void>();
		const discard = MediaAssetStagingLease.prototype.discardPath;
		let entered = 0;
		context.mock.method(MediaAssetStagingLease.prototype, 'discardPath', async function (
			this: MediaAssetStagingLease, opfs: Parameters<typeof discard>[0],
		) {
			if (++entered === 1) {
				firstCaptured.resolve();
				await finishFirst.promise;
			} else {
				secondCaptured.resolve();
				await finishSecond.promise;
			}
			await discard.call(this, opfs);
		});
		const first = store.deleteSource('source');
		await firstCaptured.promise;
		const second = store.deleteSource('source');
		await secondCaptured.promise;
		finishFirst.resolve();
		await first;
		assert.equal(fixture.files.has(source.path), false);
		fixture.files.set(source.path, new Blob(['another file']));
		finishSecond.resolve();
		await second;
		assert.equal(await fixture.files.get(source.path)?.text(), 'another file');
	} finally { await store.close(); }
});

test('take recovery keeps a published envelope until its refused OPFS unlink can be retried', async () => {
	const fixture = opfsFixture();
	const firstStore = createProjectStore(fixture.options);
	const first = await compositionFixture(firstStore);
	const processLoss = new AbortController();
	try {
		const interrupted = createComposition(first, {
			projects: {
				load: first.projects.load.bind(first.projects),
				async saveIfCurrent() {
					processLoss.abort(new DOMException('Simulated browser loss.', 'AbortError'));
					throw processLoss.signal.reason;
				},
			},
		});
		await assert.rejects(interrupted.finalize(request(), { signal: processLoss.signal }), /simulated browser loss/iu);
		const published = await first.sources.getMetadata('media-a');
		assert.ok(published?.path);
		assert.equal((await first.recovery.load(first.base.id))?.state, 'published');
		await firstStore.close();

		const recoveredStore = createProjectStore(fixture.options);
		try {
			const recovered = await compositionFixture(recoveredStore);
			const discard = { currentGeneration: 7, decision: 'discard' } as const;
			fixture.refuseNext(published.path);
			await assert.rejects(recovered.composition.recover(discard), error => error === fixture.refusal);
			assert.equal((await recovered.recovery.load(recovered.base.id))?.state, 'published');
			const replacement = await recoveredStore.beginSourceWrite('media-a');
			await replacement.write([Float32Array.of(0.875)]);
			const replaced = await replacement.commit();
			assert.equal((await recovered.composition.recover(discard)).disposition, 'discard-uncommitted');
			assert.equal(await recovered.recovery.load(recovered.base.id), null);
			assert.deepEqual([...fixture.files.keys()], [replaced.path]);
			assert.equal((await recoveredStore.readSourceChunk('media-a', 0))?.channels[0]?.[0], 0.875);
		} finally { await recoveredStore.close(); }
	} finally { await firstStore.close(); }
});

test('ordinary pruning keeps published take PCM past the pending-project retention window', async () => {
	const fixture = opfsFixture();
	const store = createProjectStore(fixture.options);
	const recording = await compositionFixture(store);
	const interruption = new AbortController();
	try {
		const interrupted = createComposition(recording, {
			projects: {
				load: recording.projects.load.bind(recording.projects),
				async saveIfCurrent() {
					interruption.abort(new DOMException('Simulated browser loss.', 'AbortError'));
					throw interruption.signal.reason;
				},
			},
		});
		await assert.rejects(interrupted.finalize(request(), { signal: interruption.signal }), /simulated browser loss/iu);
		const pending = await recording.recovery.load(recording.base.id);
		assert.equal(pending?.state, 'published');
		const result = await store.pruneUnreferencedSources({ minimumAgeMs: 0, now: Date.now() + 2 * 86_400_000 });
		assert.ok(result.retainedSourceIds.includes('media-a'));
		assert.equal(fixture.files.size, 1);
		assert.equal((await recording.composition.recover({ currentGeneration: 7, decision: 'recover' })).disposition, 'replay-published');
		assert.equal(await recording.recovery.load(recording.base.id), null);
		assert.ok(await store.getSourceMetadata('media-a'));
	} finally { await store.close(); }
});

for (const backend of ['memory', 'indexeddb'] as const) {
	for (const operation of ['delete', 'discard', 'replace'] as const) {
		test(`${backend} ${operation} preserves PCM owned by take recovery`, async () => {
			const store = createProjectStore({
				indexedDB: backend === 'indexeddb' ? createInstrumentedIndexedDB() : null,
				databaseName: `retained-take-${crypto.randomUUID()}`, preferOpfs: false,
			});
			try {
				const recording = await compositionFixture(store);
				const cancellation = new AbortController();
				const interrupted = createComposition(recording, {
					projects: {
						load: recording.projects.load.bind(recording.projects),
						async saveIfCurrent() {
							cancellation.abort(new DOMException('Simulated browser loss.', 'AbortError'));
							throw cancellation.signal.reason;
						},
					},
				});
				await assert.rejects(interrupted.finalize(request(), { signal: cancellation.signal }), /simulated browser loss/iu);
				const envelope = await recording.recovery.load(recording.base.id);
				assert.equal(envelope?.state, 'published');
				assert.ok(envelope);
				const original = await recording.sources.getMetadata('media-a');
				assert.ok(original);
				if (operation === 'delete') {
					await assert.rejects(store.deleteSource('media-a'), /retained by recording recovery/iu);
				} else if (operation === 'discard') {
					await assert.rejects(recording.sources.discardIfCurrent(original), /retained by recording recovery/iu);
					await assert.rejects(recording.sources.discardIfCurrent(original, { ...envelope, generation: envelope.generation + 1 }),
						/envelope changed before source removal/iu);
					const competing = 'take-cycle-recovery-envelope-v1:competing';
					await store.saveAnalysis(competing, { entries: [{ journal: { binding: { mediaId: 'media-a' } } }] });
					await assert.rejects(recording.sources.discardIfCurrent(original, envelope), /retained by recording recovery/iu);
					await store.deleteAnalysis(competing);
				} else {
					assert.ok(original.sourceToken);
					const writer = await store.beginSourceWrite('media-a');
					await writer.write([Float32Array.of(0.75)]);
					await assert.rejects(writer.commit({}, { ifAbsent: false, expectedSourceToken: original.sourceToken }), /retained by recording recovery/iu);
				}
				assert.deepEqual(await recording.sources.getMetadata('media-a'), original);
				assert.equal((await recording.composition.recover({ currentGeneration: 7, decision: 'discard' })).disposition, 'discard-uncommitted');
				assert.equal(await recording.recovery.load(recording.base.id), null);
				assert.equal(await recording.sources.getMetadata('media-a'), null);
			} finally { await store.close(); }
		});
	}
}

test('IndexedDB source retirement loads journal rows without materializing unrelated analysis bodies', async (context) => {
	const range = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
	Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: InstrumentedKeyRange });
	context.after(() => {
		if (range) Object.defineProperty(globalThis, 'IDBKeyRange', range);
		else Reflect.deleteProperty(globalThis, 'IDBKeyRange');
	});
	const indexedDB = createInstrumentedIndexedDB();
	const store = createProjectStore({ indexedDB, databaseName: `retention-roots-${crypto.randomUUID()}`, preferOpfs: false });
	try {
		await store.saveAnalysis('recording-recovery-v1:old', { sourceId: 'ordinary' });
		await store.saveAnalysis('take-cycle-recovery-envelope-v1:old', { mediaId: 'take' });
		for (let index = 0; index < 48; index++) {
			await store.saveAnalysis(`audio-editor-peaks-v2:${index}`, { levels: [new Float32Array(2_048)] });
		}
		await assert.rejects(store.deleteSource('ordinary'), /retained by recording recovery/iu);
		await assert.rejects(store.deleteSource('take'), /retained by recording recovery/iu);
		await store.deleteSource('free');
		assert.deepEqual(indexedDB.stats.getAllRequests.filter(({ store: name }) => name === 'analysis').map(({ returned }) => returned),
			[1, 1, 1, 1, 1, 1]);
	} finally { await store.close(); }
});

test('memory pruning protects identifiable media in a damaged take-cycle envelope', async () => {
	const store = createProjectStore({ indexedDB: null, databaseName: `damaged-take-${crypto.randomUUID()}`, preferOpfs: false });
	try {
		const writer = await store.beginSourceWrite('recoverable-recording');
		await writer.write([Float32Array.of(0.25)]);
		await writer.commit();
		const key = 'take-cycle-recovery-envelope-v1:damaged';
		const damaged = { entries: [{ journal: { binding: { mediaId: 'recoverable-recording' } } }] };
		await store.saveAnalysis(key, damaged);
		const result = await store.pruneUnreferencedSources({ minimumAgeMs: 0, now: Date.now() + 2 * 86_400_000 });
		assert.ok(result.retainedSourceIds.includes('recoverable-recording'));
		assert.deepEqual(await store.loadAnalysis(key), damaged);
		assert.equal((await store.readSourceChunk('recoverable-recording', 0))?.channels[0]?.[0], 0.25);
	} finally { await store.close(); }
});

function opfsFixture() {
	const files = new Map<string, Blob>();
	const refusal = new DOMException('The published file is temporarily busy.', 'NotAllowedError');
	let refused: string | undefined;
	const options = {
		indexedDB: createInstrumentedIndexedDB(), databaseName: `published-opfs-${crypto.randomUUID()}`,
		memoryFallback: false, preferOpfs: true,
		opfsRoot: createSourcePcmOpfsDirectory(files, { beforeRemove(path) {
			if (path !== refused) return;
			refused = undefined;
			throw refusal;
		} }),
	};
	return { files, options, refusal, refuseNext(path: string) { refused = path; } };
}
