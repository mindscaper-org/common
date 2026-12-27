/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { OpfsRepository } from '../src/common/editor/storage/opfs-repository.ts';
import type { OpfsSyncStoragePort } from '../src/common/editor/storage/opfs-sync-worker-client.ts';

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
			return { async createWritable() { return { async close() {} }; } };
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
