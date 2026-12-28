/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectStore } from '../src/common/editor/storage.js';
import { MEDIA_ASSET_STAGING_STORE_NAME } from '../src/common/editor/storage/media-asset-staging-schema.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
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
