/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { activateStoredSourceWithProgress } from '../src/common/editor/controller/source/internal/stored-source-activation.ts';
import { peakCacheKey } from '../src/common/editor/source-analysis-cache.ts';
import { createProjectStore } from '../src/common/editor/storage.js';
import { AnalysisCacheRoutingRepository } from '../src/common/editor/storage/analysis-cache-routing-repository.ts';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { KeyValueRepository } from '../src/common/editor/storage/key-value-repository.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { createStorageRepositories } from '../src/common/editor/storage/repositories.ts';
import { deferred, remainsPending, settle } from './helpers/async-test-control.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

test('cancelling activation while the analysis database opens prevents a late waveform write', async () => {
	const entered = deferred<void>();
	const open = deferred<IDBDatabase | null>();
	const abort = new AbortController();
	const reason = new Error('Cancel before analysis storage opens');
	const analysisRows = new Map<string, unknown>();
	const setRow = analysisRows.set.bind(analysisRows);
	let writes = 0;
	analysisRows.set = (key, value) => { writes++; return setRow(key, value); };
	const store = createProjectStore({
		indexedDB: null, databaseName: 'activation-held-analysis-database', preferOpfs: false,
		repositoryFactory(port: Parameters<typeof createStorageRepositories>[0], options: Parameters<typeof createStorageRepositories>[1]) {
			const repositories = createStorageRepositories(port, options);
			const analysis = new KeyValueRepository({
				memory: { ...port.memory, analysis: analysisRows },
				database: () => { entered.resolve(); return open.promise; },
			}, 'analysis');
			return { ...repositories, analysisCache: new AnalysisCacheRoutingRepository(analysis, repositories.transientAnalysisCache) };
		},
	});
	const source = { id: 'existing-source' };
	const key = peakCacheKey(source.id);
	const runtime = activationRuntime(store);
	const pending = activateStoredSourceWithProgress(runtime, source, null, { peaks: { levels: [1] }, signal: abort.signal });
	const rejection = assert.rejects(pending, (error: unknown) => error === reason);
	await entered.promise;
	abort.abort(reason);
	try {
		try { assert.equal(await remainsPending(pending), false); }
		finally { open.resolve(null); await rejection; }
		await settle();
		assert.equal(writes, 0);
		assert.equal(await store.loadAnalysis(key), null);
		assert.equal(runtime.sourcePeaks.has(source.id), false);
	} finally { await store.close(); }
});

test('cancelling an active analysis transaction preserves the previous cache row', async () => {
	const raw = createInstrumentedIndexedDB();
	const database = await openDatabase(raw as unknown as IDBFactory, 'cancel-analysis-transaction');
	const abort = new AbortController();
	const reason = new Error('Cancel during the native analysis write');
	const memory = getMemoryDatabase('cancel-analysis-transaction-fallback');
	const values = new KeyValueRepository({ memory, database: async () => database }, 'analysis');
	const key = peakCacheKey('existing-source');
	const transaction = database.transaction.bind(database);
	await values.put(key, { levels: [1] });
	database.transaction = ((...args: Parameters<IDBDatabase['transaction']>) => {
		const active = transaction(...args);
		if (args[1] !== 'readwrite') return active;
		const objectStore = active.objectStore.bind(active);
		active.objectStore = (name) => {
			const store = objectStore(name);
			const put = store.put.bind(store);
			store.put = (...values: Parameters<IDBObjectStore['put']>) => {
				const request = put(...values);
				abort.abort(reason);
				return request;
			};
			return store;
		};
		return active;
	}) as IDBDatabase['transaction'];
	try {
		await assert.rejects(values.put(key, { levels: [2] }, { signal: abort.signal }), (error: unknown) => error === reason);
		assert.deepEqual(await values.get(key), { levels: [1] });
		assert.equal(raw.stats.activeTransactions, 0);
	} finally { database.close(); }
});

for (const durable of [false, true]) {
	for (const rewrite of [false, true]) {
		test(`${durable ? 'IndexedDB' : 'memory'} rollback ${rewrite ? 'preserves an independent identical write' : 'removes its own write'}`, async () => {
			const raw = createInstrumentedIndexedDB();
			const store = createProjectStore({
				indexedDB: durable ? raw as unknown as IDBFactory : null,
				databaseName: `waveform-rollback-generation-${String(durable)}-${String(rewrite)}`,
				preferOpfs: false,
			});
			const source = { id: 'existing-source' };
			const key = peakCacheKey(source.id);
			const peaks = { levels: [1] };
			const entered = deferred<void>();
			const acknowledge = deferred<void>();
			const abort = new AbortController();
			const persist = store.saveAnalysis.bind(store);
			store.saveAnalysis = async (...args: Parameters<typeof store.saveAnalysis>) => {
				const result = await persist(...args);
				entered.resolve();
				await acknowledge.promise;
				return result;
			};
			const pending = activateStoredSourceWithProgress(activationRuntime(store), source, null, { peaks, signal: abort.signal });
			const rejection = assert.rejects(pending, { name: 'AbortError' });
			await entered.promise;
			abort.abort();
			try {
				try { if (rewrite) await persist(key, peaks); }
				finally { acknowledge.resolve(); await rejection; }
				assert.deepEqual(await store.loadAnalysis(key), rewrite ? peaks : null);
			} finally { await store.close(); }
		});
	}
}

function activationRuntime(store: ReturnType<typeof createProjectStore>) {
	return {
		store, sourcePeaks: new Map<string, unknown>(), peakCacheKey, copy: {}, engine: {},
		registerStoredChunkProvider: () => ({}), sourcePcmBytes: () => 16,
		SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES: 32, audioBufferChannels: () => [],
		sourceBuffers: Object.assign(new Map<string, unknown>(), { setIfFits: () => false }),
		cacheSourceBuffer: () => undefined, generateWaveformPeaks: () => undefined,
		generateStoredWaveformPeaks: () => undefined, readStoredAudioBuffer: () => undefined,
	};
}
