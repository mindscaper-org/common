/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';

import { createLocalizedError } from '../src/common/i18n/presentation-message.ts';
import {
	BrowserFileStorageError,
	browserFileStorageFailure,
	isWebFileLimitFailure,
	WebFileLoadLimitError,
	withWebFileLoadLimitContext,
} from '../src/common/editor/web-file-limit-failure.ts';
import { aup4PoolImportFailure } from '../src/common/editor/aup4-worker-values.js';
import { prepareMediaAssetStaging } from '../src/common/editor/storage/media-asset-staged-sink.ts';
import { createProjectStore } from '../src/common/editor/storage.js';
import { MEDIA_ASSET_STAGING_STATE_KEY, MEDIA_ASSET_STAGING_STORE_NAME } from '../src/common/editor/storage/media-asset-staging-schema.ts';
import { closedMediaAssetPathLease } from '../src/common/editor/storage/media-asset-path-staging.ts';
import { MediaAssetStagingRepository } from '../src/common/editor/storage/media-asset-staging-repository.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { OpfsRepository } from '../src/common/editor/storage/opfs-repository.ts';
import { SourceWriteRepository } from '../src/common/editor/storage/source-write-repository.ts';
import { fixtureSha256 } from './helpers/fixture-sha256.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { MemorySyncWorker, workerOnlyRoot } from './helpers/memory-opfs-sync-worker.ts';

test('web file-limit failures include quota, bounded imports, and nested OPFS writes', () => {
	assert.equal(isWebFileLimitFailure({ code: 'PROJECT_TOO_LARGE' }), true);
	assert.equal(isWebFileLimitFailure({ code: 'QUOTA_EXCEEDED' }), true);
	assert.equal(isWebFileLimitFailure(new DOMException('Disk full', 'QuotaExceededError')), true);
	for (const input of [
		'Raw PCM input exceeds the size limit.',
		'The compressed audio original exceeds the 1 GB import limit.',
		'DAWproject media sample.wav exceeds the import working memory budget.',
	] as const) {
		assert.equal(isWebFileLimitFailure(new RangeError(input)), true);
	}
	assert.equal(isWebFileLimitFailure(createLocalizedError(Error,
		{ insufficientStorage: 'Not enough storage for {operation}' },
		'insufficientStorage', { operation: 'import' })), true);
	assert.equal(isWebFileLimitFailure(new AggregateError([
		new Error('Cleanup failed'), new BrowserFileStorageError('OPFS source write', new Error('disk refused')),
	], 'Import and cleanup failed')), true);
});

test('invalid files and cancelled operations do not suggest desktop', () => {
	assert.equal(isWebFileLimitFailure(new Error('Invalid AUP4 database')), false);
	for (const input of [
		'Invalid channel count',
		'A Scape metadata record exceeds the portable byte limit.',
		'The Scape archive exceeds the declared expansion limit.',
	] as const) {
		assert.equal(isWebFileLimitFailure(new RangeError(input)), false);
	}
	assert.equal(isWebFileLimitFailure({ code: 'ABORTED' }), false);
	assert.equal(isWebFileLimitFailure(new DOMException('Cancelled', 'AbortError')), false);
	const cancelled = new DOMException('Cancelled', 'AbortError');
	assert.equal(browserFileStorageFailure('OPFS source admission', cancelled), cancelled);
});

test('only an explicit file-load boundary marks a capacity failure for the prompt', async () => {
	const quota = new DOMException('Disk full', 'QuotaExceededError');
	await assert.rejects(withWebFileLoadLimitContext(() => { throw quota; }),
		(error: unknown) => error instanceof WebFileLoadLimitError && error.cause === quota);
	const corrupt = new Error('Invalid AUP4 database');
	await assert.rejects(withWebFileLoadLimitContext(() => { throw corrupt; }), corrupt);
	assert.equal(isWebFileLimitFailure(quota), true);
	assert.ok(!(quota instanceof WebFileLoadLimitError));
});

test('a large AUP4 whose OPFS import fails reports the browser memory limit', () => {
	const opfsFailure = new Error('OPFS write refused');
	const largeFailure = aup4PoolImportFailure(opfsFailure, { size: 300, memoryLimit: 200 });
	assert.equal(largeFailure.code, 'PROJECT_TOO_LARGE');
	assert.equal(largeFailure.details?.size, 300);
	assert.equal(largeFailure.details?.limit, 200);
	assert.equal(aup4PoolImportFailure(opfsFailure, { size: 100, memoryLimit: 200 }), opfsFailure);
	const aborted = new Error('Cancelled');
	aborted.name = 'AbortError';
	assert.equal(aup4PoolImportFailure(aborted, { size: 300, memoryLimit: 200 }), aborted);
});

test('an admitted OPFS audio source open error keeps its cause and releases its lease', async (context) => {
	const failure = new Error('OPFS file creation failed');
	const { repository, worker, pathLeases } = await sourceAdmissionFixture(context);
	context.mock.method(worker, 'openWriter', async (_operationId: string, path: string) => {
		assert.deepEqual(pathLeases().map(lease => lease.path), [path]);
		throw failure;
	});
	await assert.rejects(repository.begin('source'), (error: unknown) =>
		error instanceof BrowserFileStorageError && error.cause === failure);
	assert.deepEqual(pathLeases(), []);
});

for (const primary of [new Error('OPFS file creation failed'), new DOMException('Cancelled', 'AbortError')]) {
	test(`an OPFS open ${primary.name} keeps its cause when the admitted lease cannot be released`, async (context) => {
		const cleanup = new Error('Source staging lease release failed');
		const { indexedDB, repository, worker, pathLeases } = await sourceAdmissionFixture(context);
		context.mock.method(worker, 'openWriter', async (_operationId: string, path: string) => {
			assert.deepEqual(pathLeases().map(lease => lease.path), [path]);
			indexedDB.failNextDeleteForStore(MEDIA_ASSET_STAGING_STORE_NAME, cleanup);
			throw primary;
		});
		await assert.rejects(repository.begin('source'), (error: unknown) => {
			assert.ok(error instanceof AggregateError);
			assert.deepEqual(error.errors, [error.cause, cleanup]);
			if (primary.name === 'AbortError') {
				assert.equal(error.name, 'AbortError');
				assert.equal(error.cause, primary);
			} else {
				assert.equal(error.name, 'AggregateError');
				assert.ok(error.cause instanceof BrowserFileStorageError);
				assert.equal(error.cause.cause, primary);
			}
			return true;
		});
		assert.equal(pathLeases().length, 1);
	});
}

test('refused source staging preserves the failure identity before OPFS allocates a file', async (context) => {
	const primary = new Error('Source staging admission failed');
	const { indexedDB, repository, worker, pathLeases } = await sourceAdmissionFixture(context);
	indexedDB.failNextPutForStore(MEDIA_ASSET_STAGING_STORE_NAME, primary);
	await assert.rejects(repository.begin('source'), (error: unknown) => error === primary);
	assert.equal(worker.calls.some(({ type }) => type === 'open-writer'), false);
	assert.equal(worker.files.size, 0);
	assert.deepEqual(pathLeases(), []);
});

async function sourceAdmissionFixture(context: TestContext) {
	const databaseName = `web-file-limit-source-${randomUUID()}`;
	const indexedDB = createInstrumentedIndexedDB();
	const database = await openDatabase(indexedDB as unknown as IDBFactory, databaseName);
	const port = { database: async () => database, memory: getMemoryDatabase(databaseName) };
	const worker = new MemorySyncWorker();
	const opfs = new OpfsRepository({ preferOpfs: true, opfsRoot: workerOnlyRoot(), syncWorkerClient: worker });
	context.after(() => { opfs.close(); database.close(); });
	const repository = new SourceWriteRepository({
		database: port.database,
		deleteStoredSource: async () => undefined,
		opfs,
		pcm: {} as never,
		records: {} as never,
		staging: new MediaAssetStagingRepository(port),
	});
	const pathLeases = () => indexedDB.records(databaseName, MEDIA_ASSET_STAGING_STORE_NAME).flatMap((value: unknown) =>
		value && typeof value === 'object' && 'path' in value ? [closedMediaAssetPathLease(value)] : []);
	return { indexedDB, repository, worker, pathLeases };
}

test('an OPFS media admission error releases its lease and keeps its cause', async () => {
	const failure = new Error('OPFS media file creation failed');
	let released = false;
	await assert.rejects(prepareMediaAssetStaging({
		sourceId: 'media', expectedBytes: 100, maximumMemoryBytes: 10,
		database: {} as IDBDatabase, chunks: {} as never,
		staging: { acquire: async () => ({ release: async () => { released = true; } }) } as never,
		opfs: { planBinaryWriter: async () => ({ path: 'media', open: async () => { throw failure; } }) } as never,
	}), (error: unknown) => error instanceof BrowserFileStorageError && error.cause === failure);
	assert.equal(released, true);
});

test('an OPFS media plan rejection is identified before a lease is acquired', async () => {
	const failure = new Error('OPFS plan unavailable');
	let acquired = false;
	await assert.rejects(prepareMediaAssetStaging({
		sourceId: 'media', expectedBytes: 100, maximumMemoryBytes: 10,
		database: {} as IDBDatabase, chunks: {} as never,
		staging: { acquire: async () => { acquired = true; } } as never,
		opfs: { planBinaryWriter: async () => { throw failure; } } as never,
	}), (error: unknown) => error instanceof BrowserFileStorageError && error.cause === failure);
	assert.equal(acquired, false);
});

test('a streamed media OPFS write rejection preserves cause through rollback and lease cleanup', { timeout: 15_000 }, async () => {
	const failure = new Error('OPFS write refused'), events: string[] = [];
	const files = new Map<string, Blob>();
	// Explicit Node filesystem port, not a native directory witness. The actual
	// OpfsRepository and streamed writer own planning, errors and rollback.
	const directory = {
		async getDirectoryHandle() { return directory; },
		async getFileHandle(path: string, options: Readonly<{ create?: boolean }> = {}) {
			if (!files.has(path) && !options.create) throw new DOMException('missing', 'NotFoundError');
			if (!files.has(path)) { files.set(path, new Blob()); events.push('create'); }
			return {
				async getFile() { const blob = files.get(path); assert.ok(blob); return blob; },
				async createWritable() {
					return {
						async write(bytes: ArrayBuffer) {
							assert.equal(new TextDecoder().decode(bytes), 'media');
							events.push('write'); throw failure;
						},
						async close() { events.push('close'); },
						async abort() { events.push('abort'); },
					};
				},
			};
		},
		async removeEntry(path: string) {
			events.push('remove');
			if (!files.delete(path)) throw new DOMException('missing', 'NotFoundError');
		},
	};
	const indexedDB = createInstrumentedIndexedDB(), databaseName = `web-file-limit-media-${randomUUID()}`;
	const store = createProjectStore({ indexedDB, memoryFallback: false, databaseName,
		preferOpfs: true, opfsRoot: directory as never });
	try {
		const bytes = new TextEncoder().encode('media');
		const writer = await store.beginMediaAssetWrite('source', {}, {
			expectedBytes: bytes.byteLength, expectedSha256: fixtureSha256(bytes),
		});
		const leases = indexedDB.records(databaseName, MEDIA_ASSET_STAGING_STORE_NAME).flatMap((value: unknown) =>
			value && typeof value === 'object' && 'path' in value ? [closedMediaAssetPathLease(value)] : []);
		assert.equal(leases.length, 1);
		const lease = leases[0]; assert.ok(lease && typeof lease.path === 'string');
		assert.equal(lease.sourceId, 'source'); assert.equal(files.has(lease.path), true);
		assert.equal(await store.getMediaAssetMetadata('source'), null);
		await assert.rejects(writer.write(bytes), (error: unknown) =>
			error instanceof BrowserFileStorageError && error.cause === failure);
		await assert.rejects(writer.commit(), /The streamed media writer is closed/);
		assert.deepEqual(events, ['create', 'write', 'abort', 'remove']);
		assert.equal(files.size, 0);
		assert.equal(await store.getMediaAssetMetadata('source'), null);
		assert.deepEqual(indexedDB.records(databaseName, MEDIA_ASSET_STAGING_STORE_NAME).map((value: unknown) => {
			assert.ok(value && typeof value === 'object' && 'key' in value); return value.key;
		}), [MEDIA_ASSET_STAGING_STATE_KEY]);
	} finally { await store.close(); }
});
