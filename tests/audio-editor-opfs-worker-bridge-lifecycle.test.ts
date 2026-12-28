/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { MediaAssetCleanupError } from '../src/common/editor/storage/media-asset-cleanup-error.ts';
import { OpfsSyncRepositoryBridge } from '../src/common/editor/storage/opfs-sync-repository-bridge.ts';
import { deferred } from './helpers/async-test-control.ts';
import { MemorySyncWorker, workerOnlyRoot } from './helpers/memory-opfs-sync-worker.ts';

const readOperation = 'media-asset-chunk-read';
const writeOperation = 'media-asset-chunk-write';
const path = 'media.blob';

for (const operation of ['snapshot', 'openWriter'] as const) {
	test(`OPFS cancellation during worker initialization prevents the ${operation} request`, async () => {
		const entered = deferred<void>(), resume = deferred<void>();
		const worker = new class extends MemorySyncWorker {
			override async initialize(directory: FileSystemDirectoryHandle): Promise<boolean> {
				entered.resolve();
				await resume.promise;
				return super.initialize(directory);
			}
		}();
		worker.files.set(path, Uint8Array.of(17, 91));
		const bridge = new OpfsSyncRepositoryBridge({ client: worker });
		const directory = await workerOnlyRoot().getDirectoryHandle('fixture');
		const controller = new AbortController();
		const reason = new Error(`Withdraw ${operation} before worker initialization settles`);
		try {
			const work = operation === 'snapshot' ? bridge.snapshot(directory, readOperation, path, controller.signal)
				: bridge.openWriter(directory, writeOperation, path, controller.signal);
			void work.catch(() => undefined);
			await entered.promise;
			controller.abort(reason);
			resume.resolve();
			await assert.rejects(work, error => error === reason);
			assert.deepEqual(worker.calls.map(call => call.type), ['initialize']);
			assert.deepEqual(worker.files.get(path), Uint8Array.of(17, 91));
		} finally { resume.resolve(); bridge.close(); }
	});
}

test('an active OPFS snapshot settles without delivering a File after cancellation', async () => {
	const entered = deferred<void>(), resume = deferred<void>();
	const worker = new class extends MemorySyncWorker {
		override async snapshot(...args: Parameters<MemorySyncWorker['snapshot']>): Promise<Blob> {
			entered.resolve();
			await resume.promise;
			return super.snapshot(...args);
		}
	}();
	worker.files.set(path, Uint8Array.of(13, 37));
	const bridge = new OpfsSyncRepositoryBridge({ client: worker });
	const directory = await workerOnlyRoot().getDirectoryHandle('fixture');
	const controller = new AbortController();
	const reason = new Error('Cancel after OPFS begins the snapshot');
	try {
		const work = bridge.snapshot(directory, readOperation, path, controller.signal);
		void work.catch(() => undefined);
		await entered.promise;
		controller.abort(reason);
		resume.resolve();
		await assert.rejects(work, error => error === reason);
		assert.deepEqual(worker.calls.map(call => call.type), ['initialize', 'snapshot']);
	} finally { resume.resolve(); bridge.close(); }
});

test('a cancelled async range fallback does not open a snapshot after the file handle arrives', async () => {
	const entered = deferred<void>(), resume = deferred<void>();
	const worker = new class extends MemorySyncWorker {
		override async read(...args: Parameters<MemorySyncWorker['read']>): ReturnType<MemorySyncWorker['read']> {
			if (args[2].length > 0) throw new Error('The synchronous range is busy');
			return super.read(...args);
		}
	}();
	worker.files.set(path, Uint8Array.of(13, 37));
	const bridge = new OpfsSyncRepositoryBridge({ client: worker });
	const controller = new AbortController();
	const reason = new Error('Cancel while the fallback is acquiring a handle');
	let snapshots = 0;
	const directory = {
		async getFileHandle() {
			entered.resolve();
			await resume.promise;
			return { async getFile() { snapshots++; return new Blob([Uint8Array.of(13, 37)]); } };
		},
	} as unknown as FileSystemDirectoryHandle;
	try {
		const readable = await bridge.readable(directory, readOperation, path, controller.signal);
		assert.ok(readable);
		const work = readable.arrayBuffer();
		void work.catch(() => undefined);
		await entered.promise;
		controller.abort(reason);
		resume.resolve();
		await assert.rejects(work, error => error === reason);
		assert.equal(snapshots, 0);
	} finally { resume.resolve(); bridge.close(); }
});

test('OPFS rolls back an opened writer if registering its staged cleanup fails', async () => {
	const worker = new MemorySyncWorker();
	const bridge = new OpfsSyncRepositoryBridge({ client: worker });
	const directory = await workerOnlyRoot().getDirectoryHandle('fixture');
	const reason = new Error('Staging could not register its cleanup');
	try {
		await assert.rejects(bridge.writeBytes(directory, writeOperation, path, Uint8Array.of(7).buffer, undefined, () => {
			throw reason;
		}), error => error === reason);
		assert.deepEqual(worker.calls.map(call => call.type), ['initialize', 'open-writer', 'abort-writer']);
		assert.ok(!worker.files.has(path));
	} finally { bridge.close(); }
});

for (const empty of [true, false]) {
	test(`OPFS cancellation before close rolls back ${empty ? 'an empty staged body' : 'the final written packet'}`, async () => {
		const controller = new AbortController();
		const reason = new Error('Cancel before sealing the OPFS stage');
		const worker = new class extends MemorySyncWorker {
			override async openWriter(...args: Parameters<MemorySyncWorker['openWriter']>): ReturnType<MemorySyncWorker['openWriter']> {
				const writer = await super.openWriter(...args);
				if (empty) controller.abort(reason);
				return { ...writer, async write(bytes) { await writer.write(bytes); controller.abort(reason); } };
			}
		}();
		const bridge = new OpfsSyncRepositoryBridge({ client: worker });
		const directory = await workerOnlyRoot().getDirectoryHandle('fixture');
		const body = empty ? new ArrayBuffer(0) : Uint8Array.of(67).buffer;
		try {
			await assert.rejects(bridge.writeBytes(directory, writeOperation, path, body, controller.signal), error => error === reason);
			assert.ok(!worker.calls.some(call => call.type === 'close-writer'));
			assert.equal(worker.calls.filter(call => call.type === 'abort-writer').length, 1);
			assert.ok(!worker.files.has(path));
		} finally { bridge.close(); }
	});
}

test('a retired OPFS worker cannot hide a staged cleanup failure behind fallback', async () => {
	const writeError = new Error('Retire after accepting the staged body');
	const cleanupError = new Error('No terminal receipt for staged cleanup');
	let available = true;
	const worker = new class extends MemorySyncWorker {
		isAvailable() { return available; }
		override async openWriter(...args: Parameters<MemorySyncWorker['openWriter']>): ReturnType<MemorySyncWorker['openWriter']> {
			const writer = await super.openWriter(...args);
			return { ...writer, async write() { available = false; throw writeError; }, async abort() { throw cleanupError; } };
		}
	}();
	const bridge = new OpfsSyncRepositoryBridge({ client: worker });
	const directory = await workerOnlyRoot().getDirectoryHandle('fixture');
	try {
		await assert.rejects(bridge.writeBytes(directory, writeOperation, path, Uint8Array.of(7).buffer), error => {
			assert.ok(error instanceof AggregateError);
			assert.ok(MediaAssetCleanupError.is(error));
			assert.deepEqual(error.errors, [writeError, cleanupError]);
			return true;
		});
	} finally { bridge.close(); }
});

test('an injected OPFS storage port cannot lend its mutable read buffer to Blob consumers', async () => {
	const backing = Uint8Array.of(57, 11, 42, 105);
	const bytes = backing.subarray(1, 3);
	const worker = new class extends MemorySyncWorker {
		override async read(...args: Parameters<MemorySyncWorker['read']>): ReturnType<MemorySyncWorker['read']> {
			return { size: bytes.length, bytes: args[2].length ? bytes : new Uint8Array() };
		}
	}();
	const bridge = new OpfsSyncRepositoryBridge({ client: worker });
	const directory = await workerOnlyRoot().getDirectoryHandle('fixture');
	try {
		const readable = await bridge.readable(directory, readOperation, path);
		assert.ok(readable);
		const result = await readable.arrayBuffer();
		assert.deepEqual(new Uint8Array(result), bytes);
		assert.notEqual(result, backing.buffer);
		new Uint8Array(result)[0] = 255;
		assert.deepEqual(backing, Uint8Array.of(57, 11, 42, 105));
		assert.deepEqual(new Uint8Array(await readable.arrayBuffer()), Uint8Array.of(11, 42));
	} finally { bridge.close(); }
});

test('OPFS readable slices match native Blob MIME type normalization', async () => {
	const worker = new MemorySyncWorker();
	const bytes = Uint8Array.of(21, 28);
	worker.files.set(path, bytes);
	const bridge = new OpfsSyncRepositoryBridge({ client: worker });
	const directory = await workerOnlyRoot().getDirectoryHandle('fixture');
	try {
		const readable = await bridge.readable(directory, readOperation, path);
		assert.ok(readable);
		const blob = new Blob([bytes]);
		for (const type of ['Audio/WAV', 'audio/WÄV', 'AUDIO/\u007fWAV']) {
			const slice = readable.slice(0, 1, type);
			assert.equal(slice.type, blob.slice(0, 1, type).type);
			assert.deepEqual(new Uint8Array(await slice.arrayBuffer()), Uint8Array.of(21));
		}
	} finally { bridge.close(); }
});
