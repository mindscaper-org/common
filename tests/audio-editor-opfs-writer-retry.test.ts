/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { openAsyncOpfsWriter, openAsyncPcmWriter } from '../src/common/editor/storage/opfs-async-repository.ts';
import { createOpfsBlobWritePlan } from '../src/common/editor/storage/opfs-blob-write-plan.ts';
import { createOpfsPcmWriterLifecycle } from '../src/common/editor/storage/opfs-pcm-writer-lifecycle.ts';
import { OpfsSyncRepositoryBridge } from '../src/common/editor/storage/opfs-sync-repository-bridge.ts';
import { OpfsSyncWorkerClient, type OpfsWorkerLike } from '../src/common/editor/storage/opfs-sync-worker-client.ts';
import { serializeOpfsWorkerError } from '../src/common/editor/storage/opfs-sync-worker-protocol.ts';
import { OpfsSyncWorkerRuntime } from '../src/common/editor/storage/opfs-sync-worker-runtime.ts';
import { syncBinaryWriter, syncPcmWriter } from '../src/common/editor/storage/opfs-sync-writer-adapters.ts';
import { parsePcmContainerIndex } from '../src/common/editor/wavpack/container.js';
import { crc32, PCM_ENCODING_RAW_F32LE } from '../src/common/editor/wavpack/pcm.js';

const format = { channelCount: 1, sampleRate: 48_000, chunkFrames: 2 };
const failure = new Error('Temporary failure releasing staged storage.');
const packet = () => {
	const payload = Float32Array.of(0.25, -0.5).buffer;
	return { ...format, frames: 2, encoding: PCM_ENCODING_RAW_F32LE, pcmCrc32: crc32(payload), payload };
};

function asyncDirectory() {
	const files = new Map<string, Blob>();
	const traffic = { aborts: 0, removes: 0, syncCloses: 0, rejectRemove: false, rejectAbort: false };
	const directory = {
		async getFileHandle(path: string, { create = false } = {}) {
			if (!files.has(path)) {
				if (!create) throw new DOMException('Missing staged file.', 'NotFoundError');
				files.set(path, new Blob());
			}
			return {
				async createSyncAccessHandle() {
					return {
						truncate(length: number) { files.set(path, new Blob([new Uint8Array(length)])); },
						write(bytes: Uint8Array<ArrayBuffer>, { at }: { at: number }) {
							assert.equal(at, 0);
							files.set(path, new Blob([bytes]));
							return bytes.byteLength;
						},
						flush() {},
						close() { traffic.syncCloses++; },
					};
				},
				async createWritable() {
					const parts: BlobPart[] = [];
					return {
						async write(body: BlobPart) { parts.push(body); },
						async close() { files.set(path, new Blob(parts)); },
						async abort() {
							traffic.aborts++;
							if (traffic.rejectAbort) { traffic.rejectAbort = false; throw failure; }
						},
					};
				},
			};
		},
		async removeEntry(path: string) {
			traffic.removes++;
			if (traffic.rejectRemove) { traffic.rejectRemove = false; throw failure; }
			files.delete(path);
		},
	} as unknown as FileSystemDirectoryHandle;
	return { files, directory, traffic };
}

for (const kind of ['binary', 'PCM', 'Blob plan'] as const) {
	test(`async ${kind} cleanup retries a failed removal without repeating a successful native stream abort`, async () => {
		const { files, directory, traffic } = asyncDirectory();
		let abort: () => Promise<void>;
		let path: string;
		if (kind === 'Blob plan') {
			const plan = createOpfsBlobWritePlan(directory, 'audio', new OpfsSyncRepositoryBridge({ client: null }));
			await plan.writeBytes(Uint8Array.of(1, 2).buffer);
			path = plan.path;
			abort = plan.discard;
		} else {
			path = kind === 'binary' ? 'staged.blob' : 'staged.scpcm';
			const writer = kind === 'binary'
				? await openAsyncOpfsWriter(directory, path)
				: await openAsyncPcmWriter(directory, path, format, () => undefined);
			assert.ok(writer);
			abort = writer.abort;
		}
		traffic.rejectRemove = true;
		await assert.rejects(abort(), error => error === failure);
		assert.equal(files.has(path), true);
		await Promise.all([abort(), abort()]);
		assert.equal(files.has(path), false);
		assert.equal(traffic.removes, 2);
		assert.equal(traffic.aborts, kind === 'Blob plan' ? 0 : 1);
	});
}

test('an async rollback retry preserves another writer’s same-path generation', async () => {
	const { files, directory, traffic } = asyncDirectory();
	const first = await openAsyncOpfsWriter(directory, 'same.blob', { exact: true });
	assert.ok(first);
	traffic.rejectRemove = true;
	await assert.rejects(first.abort(), error => error === failure);
	const replacement = await openAsyncOpfsWriter(directory, 'same.blob', { exact: true });
	assert.ok(replacement);
	await replacement.write('replacement');
	await replacement.close();
	await first.abort();
	assert.equal(await files.get('same.blob')?.text(), 'replacement');
	assert.equal(traffic.removes, 1);
	assert.equal(traffic.aborts, 1);
});

test('async abort retries a stream release for an existing file without removing that file', async () => {
	const { files, directory, traffic } = asyncDirectory();
	files.set('existing.blob', new Blob(['published body']));
	const writer = await openAsyncOpfsWriter(directory, 'existing.blob');
	assert.ok(writer);
	traffic.rejectAbort = true;
	await assert.rejects(writer.abort(), error => error === failure);
	await assert.rejects(writer.write('stale'), /closed/u);
	await assert.rejects(writer.close(), /closed/u);
	await writer.abort();
	assert.equal(await files.get('existing.blob')?.text(), 'published body');
	assert.equal(traffic.aborts, 2);
	assert.equal(traffic.removes, 0);
});

test('a later PCM abort acknowledges completed removal without touching the replacement path', async () => {
	const { files, directory, traffic } = asyncDirectory();
	const pcm = await openAsyncPcmWriter(directory, 'completed.scpcm', format, () => undefined);
	assert.ok(pcm);
	traffic.rejectAbort = true;
	await assert.rejects(pcm.abort(), error => error === failure);
	assert.equal(files.has('completed.scpcm'), false);
	files.set('completed.scpcm', new Blob(['independent file']));
	await pcm.abort();
	assert.equal(await files.get('completed.scpcm')?.text(), 'independent file');
	assert.equal(traffic.aborts, 1);
	assert.equal(traffic.removes, 1);
});

test('an injected synchronous binary writer retries only the unfinished part of cleanup', async () => {
	let released = 0, removed = 0;
	const writer = syncBinaryWriter('staged.blob', {
		async write() {},
		async close() {},
		async abort() { released++; },
	}, async () => { if (++removed === 1) throw failure; });
	await assert.rejects(writer.abort(), error => error === failure);
	await assert.rejects(writer.write(Uint8Array.of(1)), /closed/u);
	await assert.rejects(writer.close(), /closed/u);
	await Promise.all([writer.abort(), writer.abort()]);
	assert.deepEqual({ released, removed }, { released: 1, removed: 2 });
});

test('a PCM writer retries a failed backend-owned abort and joins overlapping retry calls', async () => {
	let aborts = 0, invalidations = 0;
	const writer = createOpfsPcmWriterLifecycle({
		path: 'staged.scpcm', metadata: format,
		writable: { async write() {}, async close() {} },
		async abortOpen() { if (++aborts === 1) throw failure; },
		abortRemovesPath: true,
		invalidate: () => { invalidations++; },
		async remove() { throw new Error('An owned abort must never fall back to pathname-only removal.'); },
	});
	await assert.rejects(writer.abort(), error => error === failure);
	await assert.rejects(writer.write(packet()), /closed/u);
	await Promise.all([writer.abort(), writer.abort()]);
	assert.deepEqual({ aborts, invalidations }, { aborts: 2, invalidations: 1 });
});

test('a PCM writer can retry handle release after the first cleanup removed its body', async () => {
	let releases = 0, removals = 0;
	const writer = syncPcmWriter('staged.scpcm', {
		async write() {},
		async close() {},
		async abort() { if (++releases === 1) throw failure; },
	}, format, () => undefined, async () => { removals++; });
	await assert.rejects(writer.abort(), error => error === failure);
	await writer.abort();
	assert.deepEqual({ releases, removals }, { releases: 2, removals: 1 });
});

test('PCM packet channel count, sample rate, and nominal size stay bound to the first admitted packet', async () => {
	const parts: BlobPart[] = [];
	const writer = syncPcmWriter('geometry.scpcm', {
		async write(bytes) { parts.push(Uint8Array.from(bytes)); },
		async close() {},
		async abort() {},
	}, format, () => undefined, async () => undefined);
	await writer.write(packet());
	for (const change of [{ channelCount: 2 }, { sampleRate: 44_100 }, { chunkFrames: 1 }]) {
		await assert.rejects(writer.write({ ...packet(), ...change }), /geometry/u);
	}
	await writer.write(packet());
	await writer.close();
	const parsed = await parsePcmContainerIndex(new Blob(parts));
	assert.equal(parsed.chunkCount, 2);
	assert.equal(parsed.frameCount, 4);
	assert.equal(parsed.sampleRate, 48_000);
});

test('closing an empty PCM writer with complete geometry persists a readable empty container', async () => {
	const parts: BlobPart[] = [];
	const writer = syncPcmWriter('empty.scpcm', {
		async write(bytes) { parts.push(Uint8Array.from(bytes)); },
		async close() {},
		async abort() {},
	}, format, () => undefined, async () => undefined);
	const stats = await writer.close();
	assert.equal(stats.storedBytes, 0);
	const parsed = await parsePcmContainerIndex(new Blob(parts));
	assert.equal(parsed.frameCount, 0);
	assert.equal(parsed.chunkCount, 0);
	assert.equal(parsed.channelCount, 1);
});

test('closing an empty PCM writer without declared geometry keeps a valid mono header', async () => {
	const parts: BlobPart[] = [];
	const writer = syncPcmWriter('unspecified.scpcm', {
		async write(bytes) { parts.push(Uint8Array.from(bytes)); },
		async close() {},
		async abort() {},
	}, {}, () => undefined, async () => undefined);
	await writer.close();
	const parsed = await parsePcmContainerIndex(new Blob(parts));
	assert.equal(parsed.chunkCount, 0);
	assert.equal(parsed.channelCount, 1);
});

test('a short final PCM packet can inherit the writer’s nominal format', async () => {
	const parts: BlobPart[] = [];
	const writer = syncPcmWriter('final-packet.scpcm', {
		async write(bytes) { parts.push(Uint8Array.from(bytes)); },
		async close() {},
		async abort() {},
	}, {}, () => undefined, async () => undefined);
	await writer.write({ ...packet(), sampleRate: 44_100 });
	const payload = Float32Array.of(0.75).buffer;
	await writer.write({ channelCount: 1, encoding: PCM_ENCODING_RAW_F32LE, payload, pcmCrc32: crc32(payload), frames: 1 });
	await writer.close();
	const parsed = await parsePcmContainerIndex(new Blob(parts));
	assert.deepEqual(parsed.entries.map(entry => entry.frames), [2, 1]);
	assert.equal(parsed.sampleRate, 44_100);
});

for (const superseded of [false, true]) {
	test(`worker PCM rollback retries a retired native writer ${superseded ? 'without removing the replacement' : 'without closing the handle again'}`,
		async () => {
			const { directory, files, traffic } = asyncDirectory();
			const runtime = new OpfsSyncWorkerRuntime({ supportsSyncAccessHandles: () => true, locks: null });
			const client = new OpfsSyncWorkerClient({ workerFactory: () => loopback(runtime) });
			try {
				assert.equal(await client.initialize(directory), true);
				const path = 'same.scpcm';
				const handle = await client.openWriter('canonical-pcm-chunk-write', path);
				const writer = syncPcmWriter(path, handle, format, () => undefined, async () => {
					throw new Error('The caller cannot remove a worker-owned body by pathname.');
				});
				traffic.rejectRemove = true;
				await assert.rejects(writer.abort(), /Temporary failure/u);
				assert.equal(traffic.syncCloses, 1);
				if (superseded) {
					const replacement = await client.openWriter('media-asset-chunk-write', path);
					await replacement.write(Uint8Array.of(7, 9));
					await replacement.close();
				}
				await writer.abort();
				assert.equal(traffic.syncCloses, superseded ? 2 : 1);
				assert.equal(traffic.removes, superseded ? 1 : 2);
				if (superseded) assert.deepEqual(new Uint8Array(await files.get(path)!.arrayBuffer()), Uint8Array.of(7, 9));
				else assert.equal(files.has(path), false);
			} finally { client.close(); }
		});
}

function loopback(runtime: OpfsSyncWorkerRuntime): OpfsWorkerLike {
	let receive: (event: MessageEvent) => void = () => undefined;
	return {
		addEventListener(type, listener) { if (type === 'message') receive = listener; },
		postMessage(message) {
			const { id } = message as { readonly id: string };
			void runtime.handle(message).then(result => {
				receive(new MessageEvent('message', { data: { id, type: 'result', result } }));
			}, error => {
				receive(new MessageEvent('message', { data: { id, type: 'error', error: serializeOpfsWorkerError(error) } }));
			});
		},
		terminate() {},
	};
}

test('an async retry cannot unlink by pathname when its rollback receipt could not be retained', async () => {
	const { files, directory, traffic } = asyncDirectory();
	const writer = await openAsyncOpfsWriter(directory, 'unverified.blob');
	assert.ok(writer);
	traffic.rejectRemove = true;
	const receiptFailure = new Error('OPFS receipt metadata is unavailable.');
	directory.getDirectoryHandle = async () => { throw receiptFailure; };
	await assert.rejects(writer.abort(), { name: 'MediaAssetCleanupError' });

	directory.getDirectoryHandle = async () => { throw new DOMException('Receipt directory is absent.', 'NotFoundError'); };
	await assert.rejects(writer.abort(), { name: 'NoModificationAllowedError' });
	assert.equal(files.has('unverified.blob'), true);
	assert.equal(traffic.removes, 1);
});
