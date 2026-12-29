/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	MAXIMUM_OPFS_SYNC_CHUNK_BYTES,
	OpfsSyncWorkerRuntime,
} from '../src/common/editor/storage/opfs-sync-worker-runtime.ts';

import { normalizeOpfsWorkerPath } from '../src/common/editor/storage/opfs-sync-worker-protocol.ts';
import { deferred } from './helpers/async-test-control.ts';

interface AccessCall {
	readonly type: string;
	readonly at?: number;
	readonly length?: number;
}

class FakeSyncAccessHandle {
	readonly calls: AccessCall[] = [];
	flushError: unknown = null;
	#bytes: Uint8Array;

	constructor(bytes: Uint8Array) { this.#bytes = bytes.slice(); }

	getSize(): number {
		this.calls.push({ type: 'size' });
		return this.#bytes.byteLength;
	}

	read(target: ArrayBufferView, options: { at: number }): number {
		const output = new Uint8Array(target.buffer, target.byteOffset, target.byteLength);
		output.set(this.#bytes.subarray(options.at, options.at + output.byteLength));
		this.calls.push({ type: 'read', at: options.at, length: output.byteLength });
		return output.byteLength;
	}

	write(source: ArrayBufferView, options: { at: number }): number {
		const input = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
		const required = options.at + input.byteLength;
		if (required > this.#bytes.byteLength) {
			const expanded = new Uint8Array(required);
			expanded.set(this.#bytes);
			this.#bytes = expanded;
		}
		this.#bytes.set(input, options.at);
		this.calls.push({ type: 'write', at: options.at, length: input.byteLength });
		return input.byteLength;
	}

	truncate(size: number): void {
		this.#bytes = this.#bytes.slice(0, size);
		this.calls.push({ type: 'truncate', length: size });
	}

	flush(): void {
		this.calls.push({ type: 'flush' });
		if (this.flushError !== null) throw this.flushError;
	}
	close(): void { this.calls.push({ type: 'close' }); }
	bytes(): Uint8Array { return this.#bytes.slice(); }
}

function fakeDirectory(initial: Record<string, Uint8Array> = {}) {
	const files = new Map<string, FakeSyncAccessHandle>(
		Object.entries(initial).map(([path, bytes]) => [path, new FakeSyncAccessHandle(bytes)]),
	);
	const opens: string[] = [];
	const removals: string[] = [];
	const directory = {
		async getFileHandle(path: string, options: { create?: boolean } = {}) {
			opens.push(path);
			let access = files.get(path);
			if (!access && options.create) {
				access = new FakeSyncAccessHandle(new Uint8Array());
				files.set(path, access);
			}
			if (!access) throw new DOMException('missing', 'NotFoundError');
			return {
				createSyncAccessHandle: async () => access,
				getFile: async () => {
					const bytes = access.bytes();
					const buffer = new ArrayBuffer(bytes.byteLength);
					new Uint8Array(buffer).set(bytes);
					return new Blob([buffer]);
				},
			};
		},
		async removeEntry(path: string) {
			removals.push(path);
			if (!files.delete(path)) throw new DOMException('missing', 'NotFoundError');
		},
	} as unknown as FileSystemDirectoryHandle;
	return { directory, files, opens, removals };
}

test('OPFS worker runtime refuses every operation until sync access capability is detected', async () => {
	const fixture = fakeDirectory({ 'media.blob': Uint8Array.of(1) });
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => false });

	assert.deepEqual(await runtime.handle({
		id: 'init', type: 'initialize', directory: fixture.directory,
	}), { supported: false });
	await assert.rejects(
		runtime.handle({
			id: 'read', type: 'read', operationId: 'media-asset-chunk-read',
			path: 'media.blob', offset: 0, length: 1,
		}),
		/not initialized/u,
	);
	assert.deepEqual(fixture.opens, []);
});

test('OPFS worker acquires the exact origin lock from the document-resolved directory scope', async () => {
	const fixture = fakeDirectory();
	const locks: string[] = [];
	const runtime = new OpfsSyncWorkerRuntime({
		supportsSyncAccessHandles: () => true,
		mutationLocks: { async request(name, _options, consume) { locks.push(name); await consume({}); } },
	});
	assert.deepEqual(await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory, mutationScope: ['outer', 'media'] }),
		{ supported: true });
	const { writerId } = await runtime.handle({ id: 'writer', type: 'open-writer', operationId: 'canonical-pcm-chunk-write', path: 'body.scpcm' });
	await runtime.handle({ id: 'abort', type: 'abort-writer', writerId });
	assert.deepEqual(locks, ['scape:opfs-write:["outer","media","body.scpcm"]']);
});

test('OPFS worker with origin locks refuses to initialize without a verified directory scope', async () => {
	const fixture = fakeDirectory();
	for (const mutationScope of [undefined, ['../other'], [''], 'media']) {
		const runtime = new OpfsSyncWorkerRuntime({
			supportsSyncAccessHandles: () => true,
			mutationLocks: { async request() { throw new Error('An unverified scope must not acquire a lock.'); } },
		});
		assert.deepEqual(await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory, mutationScope }),
			{ supported: false });
	}
	assert.deepEqual(fixture.opens, []);
});

test('OPFS worker runtime performs exact bounded reads with a short-lived sync handle', async () => {
	const fixture = fakeDirectory({ 'source.scpcm': Uint8Array.of(1, 2, 3, 4, 5) });
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });

	const result = await runtime.handle({
		id: 'read', type: 'read', operationId: 'canonical-pcm-chunk-read',
		path: 'source.scpcm', offset: 1, length: 3,
	});

	assert.equal(result.size, 5);
	assert.deepEqual([...new Uint8Array(result.bytes as ArrayBuffer)], [2, 3, 4]);
	assert.deepEqual(fixture.files.get('source.scpcm')?.calls, [
		{ type: 'size' },
		{ type: 'read', at: 1, length: 3 },
		{ type: 'close' },
	]);
	await assert.rejects(
		runtime.handle({
			id: 'past-eof', type: 'read', operationId: 'canonical-pcm-chunk-read',
			path: 'source.scpcm', offset: 4, length: 2,
		}),
		/exceeds the OPFS file/u,
	);
});

test('a late OPFS cancellation cannot poison a later request that reuses the completed id', async () => {
	const fixture = fakeDirectory({ 'source.scpcm': Uint8Array.of(1, 2, 3) });
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });
	const read = {
		id: 'reused-request',
		type: 'read',
		operationId: 'canonical-pcm-chunk-read',
		path: 'source.scpcm',
		offset: 0,
		length: 1,
	};

	await runtime.handle(read);
	assert.deepEqual(await runtime.handle({ id: read.id, type: 'cancel' }), { cancelled: true });
	const result = await runtime.handle(read);

	assert.deepEqual([...new Uint8Array(result.bytes as ArrayBuffer)], [1]);
});

test('OPFS worker runtime snapshots genuine Blob content after sync size validation', async () => {
	const fixture = fakeDirectory({ 'media.blob': Uint8Array.of(8, 9, 10) });
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });

	const result = await runtime.handle({
		id: 'snapshot', type: 'snapshot', operationId: 'media-asset-chunk-read', path: 'media.blob',
	});
	assert.equal(result.size, 3);
	assert.deepEqual([...new Uint8Array(await (result.file as Blob).arrayBuffer())], [8, 9, 10]);
	assert.deepEqual(fixture.files.get('media.blob')?.calls, [
		{ type: 'size' },
		{ type: 'close' },
	]);
});

test('OPFS worker runtime writes sequential chunks and flushes before close', async () => {
	const fixture = fakeDirectory();
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });
	const opened = await runtime.handle({
		id: 'open', type: 'open-writer', operationId: 'media-asset-chunk-write', path: 'media.blob',
	});
	const writerId = opened.writerId as string;

	await runtime.handle({ id: 'write-1', type: 'write', writerId, bytes: Uint8Array.of(4, 5).buffer });
	await runtime.handle({ id: 'write-2', type: 'write', writerId, bytes: Uint8Array.of(6).buffer });
	await runtime.handle({ id: 'close', type: 'close-writer', writerId });

	assert.deepEqual([...fixture.files.get('media.blob')!.bytes()], [4, 5, 6]);
	assert.deepEqual(fixture.files.get('media.blob')?.calls, [
		{ type: 'truncate', length: 0 },
		{ type: 'write', at: 0, length: 2 },
		{ type: 'write', at: 2, length: 1 },
		{ type: 'flush' },
		{ type: 'close' },
	]);
	await assert.rejects(
		runtime.handle({ id: 'late', type: 'write', writerId, bytes: Uint8Array.of(7).buffer }),
		/unknown OPFS writer/u,
	);
});

test('OPFS worker runtime permits cleanup after a close acknowledgement races cancellation', async () => {
	const fixture = fakeDirectory();
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });
	const { writerId } = await runtime.handle({
		id: 'open', type: 'open-writer', operationId: 'media-asset-chunk-write', path: 'staged.blob',
	});
	await runtime.handle({ id: 'close', type: 'close-writer', writerId });

	assert.deepEqual(await runtime.handle({ id: 'abort', type: 'abort-writer', writerId }), {
		removed: false,
	});
	await runtime.handle({ id: 'remove', type: 'remove', path: 'staged.blob' });
	assert.equal(fixture.files.has('staged.blob'), false);
});

test('a stale close acknowledgement cannot retire a replacement writer’s cleanup identity', async () => {
	const fixture = fakeDirectory();
	const runtime = await initializedRuntime(fixture.directory);
	const path = 'shared.blob';
	const older = await runtime.handle(writerOpen('older', path));
	await runtime.handle({ id: 'old-close', type: 'close-writer', writerId: older.writerId });
	const newer = await runtime.handle(writerOpen('newer', path));
	await runtime.handle({ id: 'new-close', type: 'close-writer', writerId: newer.writerId });
	await runtime.handle({ id: 'old-ack', type: 'release-writer', writerId: older.writerId, path });
	assert.deepEqual(await runtime.handle({ id: 'new-abort', type: 'abort-writer', writerId: newer.writerId, path }), { removed: true });
	assert.deepEqual(fixture.removals, [path]);
});

test('OPFS worker runtime releases a writer whose flush fails', async () => {
	const fixture = fakeDirectory();
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });
	const { writerId } = await runtime.handle({
		id: 'open', type: 'open-writer', operationId: 'media-asset-chunk-write', path: 'failed.blob',
	});
	const failure = new Error('quota flush failure');
	fixture.files.get('failed.blob')!.flushError = failure;

	await assert.rejects(
		runtime.handle({ id: 'close', type: 'close-writer', writerId }),
		(error: unknown) => error === failure,
	);
	assert.deepEqual(fixture.files.get('failed.blob')?.calls, [
		{ type: 'truncate', length: 0 },
		{ type: 'flush' },
		{ type: 'close' },
	]);
	await runtime.handle({ id: 'remove', type: 'remove', path: 'failed.blob' });
	assert.deepEqual(fixture.removals, ['failed.blob']);
});

test('OPFS worker runtime aborts a mid-body writer and preserves committed siblings', async () => {
	const committed = Uint8Array.of(9, 9, 9);
	const fixture = fakeDirectory({ 'committed.blob': committed });
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });
	const { writerId } = await runtime.handle({
		id: 'open', type: 'open-writer', operationId: 'media-asset-chunk-write', path: 'staged.blob',
	});
	const body = new ArrayBuffer(4);
	new Uint8Array(body).set(Uint8Array.of(1, 2, 3, 4));
	await runtime.handle({ id: 'write', type: 'write', writerId, bytes: body });
	assert.equal(fixture.files.get('staged.blob')?.bytes().byteLength, 4);

	await runtime.handle({ id: 'abort', type: 'abort-writer', writerId });
	assert.deepEqual(fixture.removals, ['staged.blob']);
	assert.equal(fixture.files.has('staged.blob'), false, 'the staged mid-body path is removed');
	assert.deepEqual(fixture.files.get('committed.blob')?.bytes(), committed, 'the committed sibling is untouched');
	await assert.rejects(
		runtime.handle({ id: 'late', type: 'write', writerId, bytes: new ArrayBuffer(1) }),
		/writer/iu,
	);
});

test('OPFS worker runtime closes and removes an aborted staged writer', async () => {
	const fixture = fakeDirectory();
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });
	const { writerId } = await runtime.handle({
		id: 'open', type: 'open-writer', operationId: 'derivative-payload-write', path: 'poster.blob',
	});

	await runtime.handle({ id: 'abort', type: 'abort-writer', writerId });
	assert.deepEqual(fixture.removals, ['poster.blob']);
	assert.equal(fixture.files.has('poster.blob'), false);
});

test('OPFS worker runtime rejects malformed purposes, paths, ranges, and chunks before filesystem I/O', async () => {
	const fixture = fakeDirectory();
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });

	for (const request of [
		{ id: 'purpose', type: 'read', operationId: 'unknown', path: 'x', offset: 0, length: 0 },
		{ id: 'path', type: 'read', operationId: 'media-asset-chunk-read', path: '../x', offset: 0, length: 0 },
		{ id: 'range', type: 'read', operationId: 'media-asset-chunk-read', path: 'x', offset: -1, length: 0 },
	]) {
		await assert.rejects(runtime.handle(request), /OPFS/u);
	}
	assert.deepEqual(fixture.opens, []);

	const { writerId } = await runtime.handle({
		id: 'open', type: 'open-writer', operationId: 'canonical-pcm-chunk-write', path: 'source.scpcm',
	});
	await assert.rejects(
		runtime.handle({
			id: 'large', type: 'write', writerId,
			bytes: new ArrayBuffer(MAXIMUM_OPFS_SYNC_CHUNK_BYTES + 1),
		}),
		/exceeds the OPFS worker chunk limit/u,
	);
	assert.deepEqual(fixture.files.get('source.scpcm')?.calls, [{ type: 'truncate', length: 0 }]);
});

test('a short native OPFS write can only be discarded and never acknowledged by close', async (context) => {
	const fixture = fakeDirectory();
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory: fixture.directory });
	const { writerId } = await runtime.handle({
		id: 'open', type: 'open-writer', operationId: 'media-asset-chunk-write', path: 'short.blob',
	});
	const access = fixture.files.get('short.blob');
	assert.ok(access);
	const realWrite = access.write.bind(access);
	const shortWrite = context.mock.method(access, 'write', (input: ArrayBufferView, range: { at: number }) => (
		realWrite(new Uint8Array(input.buffer, input.byteOffset, input.byteLength - 1), range)
	));
	const bytes = Uint8Array.of(7, 8, 9).buffer;
	const write = { type: 'write', writerId, bytes };
	await assert.rejects(runtime.handle({ ...write, id: 'short' }), /short write/u);
	shortWrite.mock.restore();
	assert.deepEqual(access.bytes(), Uint8Array.of(7, 8));
	await assert.rejects(runtime.handle({ ...write, id: 'retry' }), /short write/u);
	await assert.rejects(runtime.handle({ id: 'close', type: 'close-writer', writerId }), /short write/u);
	assert.deepEqual(access.calls.map(({ type }) => type), ['truncate', 'write']);
	await runtime.handle({ id: 'abort', type: 'abort-writer', writerId });
	assert.equal(fixture.files.has('short.blob'), false);
	assert.deepEqual(access.calls.map(({ type }) => type), ['truncate', 'write', 'close']);
});

const writerOpen = (id: string, path = 'shared.blob') => ({
	id, type: 'open-writer', operationId: 'media-asset-chunk-write', path,
});
const writerConflict = { name: 'NoModificationAllowedError' };

async function initializedRuntime(directory: FileSystemDirectoryHandle): Promise<OpfsSyncWorkerRuntime> {
	const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true });
	await runtime.handle({ id: 'init', type: 'initialize', directory });
	return runtime;
}

test('a rejected duplicate open cannot unlink the acknowledged body of its same-path predecessor', async () => {
	const fixture = fakeDirectory();
	const removal = deferred<void>();
	const removing = deferred<void>();
	const remove = fixture.directory.removeEntry.bind(fixture.directory);
	fixture.directory.removeEntry = async (path) => {
		removing.resolve();
		await removal.promise;
		await remove(path);
	};
	const get = fixture.directory.getFileHandle.bind(fixture.directory);
	fixture.directory.getFileHandle = async (path, options) => {
		if (fixture.files.has(path)) {
			return { createSyncAccessHandle: async () => {
				throw new DOMException('Native file is already locked.', 'NoModificationAllowedError');
			} } as unknown as FileSystemFileHandle;
		}
		return get(path, options);
	};
	const runtime = await initializedRuntime(fixture.directory);
	const { writerId } = await runtime.handle(writerOpen('first'));
	const bytes = Uint8Array.of(1, 2, 3);
	await runtime.handle({ id: 'write', type: 'write', writerId, bytes });
	const rejected = assert.rejects(runtime.handle(writerOpen('duplicate')), writerConflict);
	try {
		await Promise.race([rejected, removing.promise]);
		assert.deepEqual(await runtime.handle({ id: 'close', type: 'close-writer', writerId }), { size: 3 });
	} finally {
		removal.resolve();
		await rejected;
	}
	assert.deepEqual(fixture.files.get('shared.blob')?.bytes(), bytes);
	assert.deepEqual(fixture.removals, []);
});

for (const competing of ['open-writer', 'remove'] as const) test(`pending file acquisition excludes same-path ${competing}`, async () => {
	const fixture = fakeDirectory();
	const entered = deferred<void>();
	const release = deferred<void>();
	const get = fixture.directory.getFileHandle.bind(fixture.directory);
	fixture.directory.getFileHandle = async (path, options) => {
		const file = await get(path, options);
		if (path === 'shared.blob' && options?.create) {
			entered.resolve();
			await release.promise;
		}
		return file;
	};
	const runtime = await initializedRuntime(fixture.directory);
	const opening = runtime.handle(writerOpen('first'));
	await entered.promise;
	try {
		const request = competing === 'open-writer' ? writerOpen('duplicate') : { id: 'delete', type: 'remove', path: 'shared.blob' };
		const competingResult = await Promise.allSettled([runtime.handle(request)]);
		for (const result of competingResult) if (result.status === 'fulfilled' && result.value.writerId) {
			await runtime.handle({ id: 'unexpected-close', type: 'close-writer', writerId: result.value.writerId });
		}
		assert.equal(competingResult[0]?.status, 'rejected');
		assert.deepEqual(fixture.removals, []);
		assert.deepEqual(fixture.opens, ['shared.blob', 'shared.blob']);
		const sibling = await runtime.handle(writerOpen('sibling', 'sibling.blob'));
		await runtime.handle({ id: 'close-sibling', type: 'close-writer', writerId: sibling.writerId });
	} finally {
		release.resolve();
		const { writerId } = await opening;
		await runtime.handle({ id: 'close-first', type: 'close-writer', writerId });
	}
	assert.equal(fixture.files.has('shared.blob'), true);
});

for (const cleanup of ['abort-writer', 'remove'] as const) test(`same-path replacement is refused until ${cleanup} releases ownership`, async () => {
	const fixture = fakeDirectory();
	const entered = deferred<void>();
	const release = deferred<void>();
	const remove = fixture.directory.removeEntry.bind(fixture.directory);
	fixture.directory.removeEntry = async (path) => {
		entered.resolve();
		await release.promise;
		await remove(path);
	};
	const runtime = await initializedRuntime(fixture.directory);
	const { writerId } = await runtime.handle(writerOpen('first'));
	if (cleanup === 'remove') await runtime.handle({ id: 'first-close', type: 'close-writer', writerId });
	const removing = runtime.handle({ id: 'discard', type: cleanup, path: 'shared.blob', writerId });
	await entered.promise;
	try {
		await assert.rejects(runtime.handle(writerOpen('early')), writerConflict);
		assert.deepEqual(fixture.opens, ['shared.blob', 'shared.blob', 'shared.blob']);
	} finally {
		release.resolve();
		await removing;
	}
	const replacement = await runtime.handle(writerOpen('replacement'));
	const bytes = Uint8Array.of(7, 9);
	await runtime.handle({ id: 'write', type: 'write', writerId: replacement.writerId, bytes });
	await runtime.handle({ id: 'close', type: 'close-writer', writerId: replacement.writerId });
	assert.deepEqual(fixture.files.get('shared.blob')?.bytes(), bytes);
});

test('a native OPFS writer lock refusal preserves the file owned by another context', async () => {
	const content = Uint8Array.of(9, 3);
	const fixture = fakeDirectory({ 'shared.blob': content });
	const refusal = new DOMException('Another context has a native file lock.', 'NoModificationAllowedError');
	fixture.directory.getFileHandle = async () => ({
		createSyncAccessHandle: async () => { throw refusal; },
	}) as unknown as FileSystemFileHandle;
	const runtime = await initializedRuntime(fixture.directory);
	await assert.rejects(runtime.handle(writerOpen('refused')), (error) => error === refusal);
	assert.deepEqual(fixture.files.get('shared.blob')?.bytes(), content);
	assert.deepEqual(fixture.removals, []);
});


test('UTF-8 path validation can accept short names and refuse oversized input without encoding', context => {
	const encode = TextEncoder.prototype.encode;
	let calls = 0;
	context.mock.method(TextEncoder.prototype, 'encode', function(this: TextEncoder, input?: string) {
		calls++;
		return encode.call(this, input);
	});
	const short = '\u0800'.repeat(85);
	assert.equal(normalizeOpfsWorkerPath(short), short);
	assert.throws(() => normalizeOpfsWorkerPath('x'.repeat(10_000)), /safe OPFS path/u);
	assert.equal(calls, 0);
	const maximum = `${'🙂'.repeat(63)}abc`;
	assert.equal(normalizeOpfsWorkerPath(maximum), maximum);
	assert.throws(() => normalizeOpfsWorkerPath(`${maximum}d`), /safe OPFS path/u);
	assert.equal(calls, 2);
});
