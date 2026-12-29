/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { OpfsRepository } from '../src/common/editor/storage/opfs-repository.ts';
import type { OpfsSyncStoragePort } from '../src/common/editor/storage/opfs-sync-worker-client.ts';
import { fixtureError } from './helpers/fixture-error.ts';

function unusedStorageWorker(): OpfsSyncStoragePort {
	return {
		async initialize() { return false; },
		async read() { return assert.fail('Unexpected worker read.'); },
		async snapshot() { return assert.fail('Unexpected worker snapshot.'); },
		async openWriter() { return assert.fail('Unexpected worker open.'); },
		async remove() { return assert.fail('Unexpected worker remove.'); },
		close() {},
	};
}

test('an available worker refusal never invokes bridge cleanup or opens a fallback PCM stream', async () => {
	const failure = new DOMException('The OPFS path has an active writer.', 'NoModificationAllowedError');
	const operations: string[] = [];
	const worker: OpfsSyncStoragePort = {
		...unusedStorageWorker(),
		async initialize() { return true; },
		async openWriter() { operations.push('sync-open'); throw failure; },
		async remove() { operations.push('sync-remove'); },
	};
	const directory = {
		async getFileHandle() { operations.push('async-open'); throw failure; },
		async removeEntry() { operations.push('async-remove'); },
	};
	const repository = new OpfsRepository({
		preferOpfs: true,
		opfsRoot: { async getDirectoryHandle() { return directory; } } as unknown as FileSystemDirectoryHandle,
		syncWorkerClient: worker,
	});
	await assert.rejects(repository.createPcmWriter('shared'), error => error === failure);
	assert.deepEqual(operations, ['sync-open']);
});

test('an unavailable worker still permits asynchronous PCM acquisition without a speculative delete', async () => {
	const operations: string[] = [];
	const worker: OpfsSyncStoragePort = {
		...unusedStorageWorker(),
		async initialize() { return true; },
		isAvailable() { return !operations.includes('worker-lost'); },
		async openWriter() { operations.push('worker-lost'); throw new Error('OPFS worker stopped.'); },
		async remove() { operations.push('sync-remove'); },
	};
	const directory = {
		async getFileHandle() {
			operations.push('async-open');
			return { async createWritable() { return { async write() {}, async close() {} }; } };
		},
	};
	const repository = new OpfsRepository({
		preferOpfs: true,
		opfsRoot: { async getDirectoryHandle() { return directory; } } as unknown as FileSystemDirectoryHandle,
		syncWorkerClient: worker,
	});
	const writer = await repository.createPcmWriter('fallback');
	assert.ok(writer);
	await writer.close();
	assert.deepEqual(operations, ['worker-lost', 'async-open']);
});

test('async PCM stream refusal cannot remove an existing file without a writable handle', async () => {
	const operations: string[] = [];
	const directory = {
		async getFileHandle() {
			return { async createWritable() {
				operations.push('stream-refused');
				throw new DOMException('OPFS file locked.', 'NoModificationAllowedError');
			} };
		},
		async removeEntry() { operations.push('file-deleted'); },
	};
	const repository = new OpfsRepository({
		preferOpfs: true,
		opfsRoot: { async getDirectoryHandle() { return directory; } } as unknown as FileSystemDirectoryHandle,
		syncWorkerClient: null,
	});
	assert.equal(await repository.createPcmWriter('async-shared'), null);
	assert.deepEqual(operations, ['stream-refused']);
});

test('Blob admission refusal preserves the worker-owned path without deleting it', async () => {
	const operations: string[] = [];
	const worker: OpfsSyncStoragePort = {
		...unusedStorageWorker(),
		async initialize() { return true; },
		async openWriter() {
			operations.push('refused');
			const failure = new Error('OPFS file locked.');
			failure.name = 'NoModificationAllowedError';
			throw failure;
		},
		async remove() { operations.push('sync-remove'); },
	};
	const directory = {
		async getFileHandle() { operations.push('async-open'); throw new Error('Unexpected asynchronous open.'); },
		async removeEntry() { operations.push('async-remove'); },
	};
	const repository = new OpfsRepository({
		preferOpfs: true,
		opfsRoot: { async getDirectoryHandle() { return directory; } } as unknown as FileSystemDirectoryHandle,
		syncWorkerClient: worker,
	});
	assert.equal(await repository.writeBlob('refused', new Blob(['body'])), null);
	assert.deepEqual(operations, ['refused']);
});

for (const change of ['refused open', 'cancelled open', 'abort before close', 'failed close'] as const) {
	test(`async binary replacement preserves its existing file after ${change}`, async () => {
		const files = new Map<string, Blob>(), previous = new Blob(['previous bytes']);
		const caller = new AbortController(), failure = new DOMException('Native write refused.', 'QuotaExceededError');
		let removals = 0, streamAborts = 0;
		const directory = {
			async getFileHandle(path: string) {
				assert.equal(files.get(path), previous);
				return { async createWritable() {
					if (change === 'refused open') throw failure;
					if (change === 'cancelled open') caller.abort(failure);
					return { async close() { throw failure; }, async abort() { streamAborts++; } };
				} };
			},
			async removeEntry(path: string) { removals++; files.delete(path); },
		};
		const repository = new OpfsRepository({
			preferOpfs: true, syncWorkerClient: null,
			opfsRoot: { getDirectoryHandle: async () => directory } as unknown as FileSystemDirectoryHandle,
		});
		const plan = await repository.planBinaryWriter('previous', { signal: caller.signal });
		assert.ok(plan); files.set(plan.path, previous);
		if (change === 'refused open') assert.equal(await plan.open(), null);
		else if (change === 'cancelled open') await assert.rejects(plan.open(), error => error === failure);
		else {
			const writer = await plan.open();
			assert.ok(writer);
			if (change === 'failed close') await assert.rejects(writer.close(), error => error === failure);
			await writer.abort();
		}
		assert.equal(files.get(plan.path), previous);
		assert.equal(removals, 0);
		assert.equal(streamAborts, change === 'refused open' ? 0 : 1);
	});
}

test('async PCM admission reclaims a file made empty by its own failed open', async () => {
	const files = new Set<string>();
	let removals = 0;
	const directory = {
		async getFileHandle(path: string, options?: { create?: boolean }) {
			if (options?.create) files.add(path);
			if (!files.has(path)) throw new DOMException('Native file is absent.', 'NotFoundError');
			return { async createWritable() { throw new DOMException('Writable stream refused.', 'QuotaExceededError'); } };
		},
		async removeEntry(path: string) { removals++; files.delete(path); },
	};
	const repository = new OpfsRepository({
		preferOpfs: true, syncWorkerClient: null,
		opfsRoot: { getDirectoryHandle: async () => directory } as unknown as FileSystemDirectoryHandle,
	});
	assert.equal(await repository.createPcmWriter('new-source'), null);
	assert.equal(files.size, 0);
	assert.equal(removals, 1);
});

test('an error named NotFoundError cannot grant async creation and cleanup rights', async () => {
	const operations: string[] = [];
	const directory = {
		async getFileHandle(_path: string, options?: { create?: boolean }) {
			operations.push(options?.create ? 'create' : 'lookup');
			throw fixtureError('Unconfirmed file lookup.', { name: 'NotFoundError' });
		},
		async removeEntry() { operations.push('remove'); },
	};
	const repository = new OpfsRepository({
		preferOpfs: true, syncWorkerClient: null,
		opfsRoot: { getDirectoryHandle: async () => directory } as unknown as FileSystemDirectoryHandle,
	});
	const plan = await repository.planBinaryWriter('uncertain');
	assert.ok(plan);
	assert.equal(await plan.open(), null);
	assert.deepEqual(operations, ['lookup']);
});
