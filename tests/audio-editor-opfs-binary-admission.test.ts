/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectStore } from '../src/common/editor/storage.js';
import { isMissingMediaAssetError } from '../src/common/editor/storage/media-asset-load-repository.ts';
import { OpfsRepository } from '../src/common/editor/storage/opfs-repository.ts';
import type { OpfsSyncStoragePort } from '../src/common/editor/storage/opfs-sync-worker-client.ts';
import { deferred } from './helpers/async-test-control.ts';
import { fixtureError } from './helpers/fixture-error.ts';

const body = new File(['asset'], 'original.blob');
const record = { sourceId: 'original', storage: 'opfs', path: body.name, size: body.size, mimeType: 'video/webm' };
const missing = () => new DOMException('Native entry is absent.', 'NotFoundError');
const denied = () => new DOMException('Access to the origin storage was denied.', 'NotAllowedError');
async function assetText(reader: OpfsRepository) {
	const snapshot = await reader.loadBinaryRecord(record, 'Missing content.');
	assert.equal(snapshot.type, record.mimeType);
	return new TextDecoder().decode(await snapshot.arrayBuffer());
}
const read = () => ({ getFile: async () => body });
const directory = { getFileHandle: async () => read() };

function root(getDirectoryHandle: (name: string, options?: FileSystemGetDirectoryOptions) => Promise<unknown>) {
	return { getDirectoryHandle } as unknown as FileSystemDirectoryHandle;
}
function manager(getDirectory: () => Promise<FileSystemDirectoryHandle>) {
	return { getDirectory } as unknown as StorageManager;
}
function repository(options: Partial<ConstructorParameters<typeof OpfsRepository>[0]> = {}) {
	return new OpfsRepository({ preferOpfs: true, syncWorkerClient: null, ...options });
}
function storeWith(rootHandle: FileSystemDirectoryHandle) {
	const store = createProjectStore({ indexedDB: null, memoryFallback: true, preferOpfs: true,
		opfsRoot: rootHandle, databaseName: crypto.randomUUID() });
	store.memory.mediaAssets.set(record.sourceId, record);
	return store;
}

test('retained media loads preserve native permission failures, while exact absence still permits recovery', async context => {
	let failure = denied();
	const store = storeWith(root(async () => ({ async getFileHandle() { throw failure; } })));
	context.after(() => store.close());
	await assert.rejects(store.loadMediaAsset(record.sourceId), error => error === failure && !isMissingMediaAssetError(error));
	failure = missing();
	await assert.rejects(store.loadMediaAsset(record.sourceId), isMissingMediaAssetError);
});

test('a modeled NotFoundError on the file API proves no absence', async context => {
	const failure = fixtureError('Unconfirmed file lookup.', { name: 'NotFoundError' });
	const store = storeWith(root(async () => ({ async getFileHandle() { throw failure; } })));
	context.after(() => store.close());
	await assert.rejects(store.loadMediaAsset(record.sourceId), error => error === failure && !isMissingMediaAssetError(error));
	await assert.rejects(store.readMediaAssetVerificationSnapshot(record.sourceId), error => error === failure);
});

test('absence of an OPFS API for a retained row is an unavailable backend', async () => {
	await assert.rejects(repository({ preferOpfs: false }).loadBinaryRecord(record, 'Missing content.'), /storage is unavailable/u);
});

test('a NotFoundError from obtaining the storage root proves no missing media', async () => {
	const failure = missing();
	const reader = repository({ storageManager: manager(async () => { throw failure; }) });
	await assert.rejects(reader.loadBinaryRecord(record, 'Missing content.'), error => (
		error instanceof Error && error.cause === failure && !isMissingMediaAssetError(error)
	));
});

test('async directory rejection falls back for writes, and concurrent retry shares one new lookup', async () => {
	let calls = 0;
	const reader = repository({ opfsRoot: root(async () => {
		calls += 1;
		if (calls === 1) throw denied();
		return directory;
	}) });
	assert.equal(await reader.directory(), null);
	assert.deepEqual(await Promise.all([reader.directory(), reader.directory()]), [directory, directory]);
	assert.equal(calls, 2);
});

test('a failed root acquisition can recover on the next retained body read', async () => {
	let calls = 0;
	const failure = denied();
	const reader = repository({ storageManager: manager(async () => {
		calls += 1;
		if (calls === 1) throw failure;
		return root(async () => directory);
	}) });
	await assert.rejects(reader.loadBinaryRecord(record, 'Missing content.'), error => error === failure);
	assert.equal(await assetText(reader), 'asset');
	assert.equal(calls, 2);
});

test('a retained read never creates a missing namespace or blocks a later write from creating it', async () => {
	const opens: (boolean | undefined)[] = [];
	const reader = repository({ opfsRoot: root(async (_name, options) => {
		opens.push(options?.create);
		if (!options?.create) throw missing();
		return directory;
	}) });
	await assert.rejects(reader.loadBinaryRecord(record, 'Missing content.'), /Missing content/u);
	assert.deepEqual(opens, [false]);
	assert.equal(await reader.directory(), directory);
	assert.equal(await assetText(reader), 'asset');
	assert.deepEqual(opens, [false, true]);
});

test('a pre-aborted verification snapshot opens no directory', async () => {
	const failure = new Error('Verification cancelled.');
	let calls = 0;
	const reader = repository({ opfsRoot: root(async () => { calls += 1; return directory; }) });
	await assert.rejects(reader.binaryFileSnapshot(body.name, AbortSignal.abort(failure)), error => error === failure);
	assert.equal(calls, 0);
});

test('cancellation while waiting for the storage root starts no subsequent directory lookup', async () => {
	const entered = deferred<void>(), pending = deferred<FileSystemDirectoryHandle>();
	const cancellation = new AbortController();
	let calls = 0;
	const reader = repository({ storageManager: manager(() => { entered.resolve(); return pending.promise; }) });
	const snapshot = reader.binaryFileSnapshot(body.name, cancellation.signal);
	const rejected = assert.rejects(snapshot, error => error === cancellation.signal.reason);
	await entered.promise;
	cancellation.abort();
	pending.resolve(root(async () => { calls += 1; return directory; }));
	await rejected;
	assert.equal(calls, 0);
});

for (const mode of ['point load', 'verification'] as const) {
	void test(`aborting a retained ${mode} while its file handle opens skips the snapshot`, async context => {
		const entered = deferred<void>(), pending = deferred<{ getFile(): Promise<File> }>();
		let snapshots = 0;
		const cancellation = new AbortController();
		const store = storeWith(root(async () => ({ getFileHandle() { entered.resolve(); return pending.promise; } })));
		context.after(() => store.close());
		const operation = mode === 'point load' ? store.loadMediaAsset(record.sourceId, { signal: cancellation.signal })
			: store.readMediaAssetVerificationSnapshot(record.sourceId, cancellation.signal);
		const rejected = assert.rejects(operation, error => error === cancellation.signal.reason);
		await entered.promise;
		cancellation.abort();
		pending.resolve({ async getFile() { snapshots += 1; return body; } });
		await rejected;
		assert.equal(snapshots, 0);
	});
}

test('worker-reported absence is checked on the acquired directory before declaring a body missing', async () => {
	let directReads = 0, failure: Error | undefined;
	const worker: OpfsSyncStoragePort = {
		initialize: async () => true,
		snapshot: async () => { throw fixtureError('Worker could not open the body.', { name: 'NotFoundError' }); },
		read: async () => assert.fail('Unexpected positional read'),
		openWriter: async () => assert.fail('Unexpected writer'),
		remove: async () => assert.fail('Unexpected removal'),
		close() {},
	};
	const reader = repository({ syncWorkerClient: worker, opfsRoot: root(async () => ({
		async getFileHandle() { directReads += 1; if (failure) throw failure; return read(); },
	})) });
	assert.equal(await assetText(reader), 'asset');
	failure = denied();
	await assert.rejects(reader.loadBinaryRecord(record, 'Missing content.'), error => error === failure);
	failure = missing();
	await assert.rejects(reader.loadBinaryRecord(record, 'Missing content.'), /Missing content/u);
	assert.equal(directReads, 3);
});
