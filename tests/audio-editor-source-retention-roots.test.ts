/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectStore } from '../src/common/editor/storage.js';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { RawPcmSpoolRepository } from '../src/common/editor/storage/raw-pcm-spool-repository.ts';
import { SourceRecordRepository } from '../src/common/editor/storage/source-record-repository.ts';
import type { OwnedAudioSourceWriter } from '../src/common/editor/storage/source-write-repository.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

for (const backend of ['memory', 'indexeddb'] as const) {
	for (const publish of [false, true]) {
		void test(`${backend} cleanup retains ${publish ? 'a source published' : 'a writer admitted'} after taking its inventory`, async t => {
			const indexedDB = backend === 'indexeddb' ? createInstrumentedIndexedDB() : null;
			const databaseName = `late-audio-source-${crypto.randomUUID()}`;
			const store = createProjectStore({ indexedDB, databaseName, memoryFallback: !indexedDB, preferOpfs: false });
			let writer: OwnedAudioSourceWriter | undefined;
			t.after(async () => { try { await writer?.abort(); } finally { await store.close(); } });
			await store.ready();
			const listAll = RawPcmSpoolRepository.prototype.listAll;
			t.mock.method(RawPcmSpoolRepository.prototype, 'listAll', async function (this: RawPcmSpoolRepository) {
				writer = await store.beginSourceWrite('late:source', { sampleRate: 48_000, chunkFrames: 1 });
				await writer.write([Float32Array.of(0.25)]);
				if (publish) {
					await writer.commit();
					assert.equal((await store.mediaRepository.activeAssetStaging()).mediaChunkTokens.size, 0);
				}
				return listAll.call(this);
			});

			await store.cleanupTemporaryAssets({ maximumAgeMs: -60_000 });
			assert.ok(writer, 'The competing writer ran after the initial retention inventory.');
			if (!publish) await writer.commit();
			assert.equal((await store.getSourceMetadata('late:source'))?.frameCount, 1);
			const samples: number[] = [];
			for await (const chunk of store.readSourceChunks('late:source')) samples.push(...chunk.channels[0]);
			assert.deepEqual(samples, [0.25]);
		});
	}
}

void test('temporary cleanup reads source paths and tokens without materializing source metadata', async t => {
	const indexedDB = createInstrumentedIndexedDB();
	const databaseName = `source-retention-${crypto.randomUUID()}`;
	const store = createProjectStore({ indexedDB, databaseName, memoryFallback: false, preferOpfs: false });
	t.after(async () => { await store.close(); });
	await store.ready();
	for (let index = 0; index < 130; index++) {
		const key = String(index).padStart(3, '0');
		indexedDB.seedRecord(databaseName, 'sources', {
			id: key, sourceToken: key, path: `${key}.scpcm`, payload: new Blob([new Uint8Array(2048)]),
		});
	}
	indexedDB.seedRecord(databaseName, 'sources', {
		id: 'duplicate-source-root', sourceToken: '000', path: '129.scpcm',
	});
	for (const sourceToken of ['000', '129', 'orphan']) {
		indexedDB.seedRecord(databaseName, 'sourceChunks', { key: `${sourceToken}:0`, sourceToken, createdAt: 0 });
	}
	const captured: ReadonlySet<string>[] = [];
	t.mock.method(store.opfsRepository!, 'cleanupOrphans', async (paths: ReadonlySet<string>) => { captured.push(paths); });
	indexedDB.stats.getAllRequests.length = 0;
	indexedDB.stats.cursorRequests.length = 0;
	indexedDB.stats.keyCursorRequests.length = 0;
	await store.cleanupTemporaryAssets({ maximumAgeMs: 0 });
	assert.equal(captured[0]?.size, 130);
	assert.ok(captured[0]?.has('000.scpcm') && captured[0].has('129.scpcm'));
	assert.deepEqual(indexedDB.records(databaseName, 'sourceChunks').map(({ key }: { key: string }) => key), ['000:0', '129:0']);
	const bulk = indexedDB.stats.getAllRequests.filter(({ store: name }: { store: string }) => name === 'sources');
	const values = indexedDB.stats.cursorRequests.filter(({ store: name }) => name === 'sources');
	const roots = indexedDB.stats.keyCursorRequests
		.filter(({ store: name, query }) => name === 'sources' && query === undefined)
		.map(({ index, delivered }) => ({ index, delivered }));
	assert.equal(bulk.length, 0);
	assert.equal(values.length, 0);
	assert.deepEqual(roots.sort((left, right) => String(left.index).localeCompare(String(right.index))), [
		{ index: 'path', delivered: 130 },
		{ index: 'sourceToken', delivered: 130 },
	]);
});

void test('temporary cleanup does not clone any unrelated source metadata in the memory backend', async t => {
	const databaseName = `source-retention-${crypto.randomUUID()}`;
	const memory = getMemoryDatabase(databaseName);
	const store = createProjectStore({ indexedDB: null, databaseName, memoryFallback: true, preferOpfs: false });
	t.after(async () => { await store.close(); });
	await store.ready();
	const metadata = { id: 'keep', sourceToken: 'keep', path: 'keep.scpcm', payload: new Uint8Array(65_536) };
	memory.sources.set('keep', metadata);
	memory.sourceChunks.set('keep:0', { key: 'keep:0', sourceToken: 'keep', createdAt: 0 });
	memory.sourceChunks.set('orphan:0', { key: 'orphan:0', sourceToken: 'orphan', createdAt: 0 });
	const observed: ReadonlySet<string>[] = [];
	t.mock.method(store.opfsRepository!, 'cleanupOrphans', async (paths: ReadonlySet<string>) => { observed.push(paths); });
	const clone = globalThis.structuredClone;
	let clonedBytes = 0;
	t.mock.method(globalThis, 'structuredClone', function<Value>(value: Value, options?: StructuredSerializeOptions): Value {
		if (value === metadata as unknown) clonedBytes += metadata.payload.byteLength;
		return clone(value, options);
	});

	await store.cleanupTemporaryAssets({ maximumAgeMs: 0 });
	assert.deepEqual([...(observed[0] ?? [])], ['keep.scpcm']);
	assert.deepEqual([...memory.sourceChunks.keys()], ['keep:0']);
	t.diagnostic(`unrelated source metadata bytes cloned ${clonedBytes}`);
	assert.equal(clonedBytes, 0);
});

void test('chunk cleanup rechecks the modification cutoff if a record changed before its deletion transaction', async t => {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `chunk-cleanup-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	t.after(() => database.close());
	const repository = new SourceRecordRepository({ memory: getMemoryDatabase(name), database: async () => database });
	const stale = { key: 'stale:0', sourceToken: 'stale', index: 0, createdAt: 1 };
	const changed = { key: 'changed:0', sourceToken: 'changed', index: 0, createdAt: 1 };
	const replacement = { ...changed, createdAt: 100, payload: Uint8Array.of(17, 19) };
	indexedDB.seedRecord(name, 'sourceChunks', stale);
	indexedDB.seedRecord(name, 'sourceChunks', changed);
	const transaction = database.transaction.bind(database);
	let replaced = false;
	t.mock.method(database, 'transaction', (stores: string | string[], mode?: IDBTransactionMode) => {
		if (!replaced && mode === 'readwrite' && (stores === 'sourceChunks' || Array.isArray(stores) && stores.includes('sourceChunks'))) {
			replaced = true;
			indexedDB.seedRecord(name, 'sourceChunks', replacement);
		}
		return transaction(stores, mode);
	});

	await repository.cleanupStaleChunks(new Set(), 100);
	assert.equal(replaced, true, 'An intervening writer replaced the old chunk before deletion was admitted.');
	assert.deepEqual(indexedDB.records(name, 'sourceChunks'), [replacement]);
});
