/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { OpfsRepository } from '../src/common/editor/storage/opfs-repository.ts';
import { syncPcmWriter } from '../src/common/editor/storage/opfs-sync-writer-adapters.ts';
import type {
	OpfsSyncStoragePort,
	OpfsSyncWriter,
} from '../src/common/editor/storage/opfs-sync-worker-client.ts';
import { crc32, PCM_ENCODING_RAW_F32LE } from '../src/common/editor/wavpack/index.js';
import { deferred as createTestDeferred } from './helpers/async-test-control.ts';

interface PcmWriter {
	write(chunk: Record<string, unknown> & {
		readonly frames: number;
		readonly channelCount: number;
		readonly sampleRate: number;
		readonly chunkFrames: number;
	}): Promise<void>;
	close(): Promise<Record<string, unknown>>;
}

interface BlockedWriterHarness {
	readonly writer: PcmWriter;
	readonly writes: () => number;
	readonly closes: () => number;
	releasePayload(): void;
}

type WriterFactory = () => Promise<BlockedWriterHarness>;

const writerFactories: ReadonlyArray<readonly [string, WriterFactory]> = [
	['worker-backed', async () => {
		let writes = 0;
		let closes = 0;
		const { promise: payloadGate, resolve: releasePayload } = createTestDeferred<void>();
		const backend: OpfsSyncWriter = {
			async write() {
				writes += 1;
				if (writes === 2) await payloadGate;
			},
			async close() { closes += 1; },
			async abort() {},
		};
		return {
			writer: syncPcmWriter(
				'worker-race.scpcm', backend, { sampleRate: 48_000, chunkFrames: 2 },
				() => undefined, async () => undefined,
			),
			writes: () => writes,
			closes: () => closes,
			releasePayload,
		};
	}],
	['async', async () => {
		let writes = 0;
		let closes = 0;
		const { promise: payloadGate, resolve: releasePayload } = createTestDeferred<void>();
		const writable = {
			async write() {
				writes += 1;
				if (writes === 2) await payloadGate;
			},
			async close() { closes += 1; },
			async abort() {},
		};
		const directory = {
			async getFileHandle() {
				return { async createWritable() { return writable; } };
			},
			async removeEntry() {},
		} as unknown as FileSystemDirectoryHandle;
		const repository = new OpfsRepository({
			preferOpfs: true,
			opfsRoot: {
				async getDirectoryHandle() { return directory; },
			} as unknown as FileSystemDirectoryHandle,
			syncWorkerClient: unavailableSyncWorker(),
		});
		const writer = await repository.createPcmWriter(
			'async-race', { sampleRate: 48_000, chunkFrames: 2 },
		);
		assert.ok(writer);
		return { writer, writes: () => writes, closes: () => closes, releasePayload };
	}],
];

for (const [backendName, createWriter] of writerFactories) {
	test(`${backendName} PCM close waits for a started write and joins concurrent closes`, async () => {
		const harness = await createWriter();
		const writing = harness.writer.write(pcmChunk());
		await waitFor(() => harness.writes() === 2);
		const firstClose = harness.writer.close();
		const secondClose = harness.writer.close();
		await settleMicrotasks();
		const closesBeforeWriteSettled = harness.closes();

		harness.releasePayload();
		const [writeResult, firstCloseResult, secondCloseResult] = await Promise.allSettled([
			writing, firstClose, secondClose,
		]);

		assert.equal(closesBeforeWriteSettled, 0, 'the container must not finalize ahead of its active write');
		assert.equal(writeResult.status, 'fulfilled');
		assert.equal(firstCloseResult.status, 'fulfilled');
		assert.equal(secondCloseResult.status, 'fulfilled');
		assert.deepEqual(firstCloseResult, secondCloseResult);
		assert.equal(harness.closes(), 1, 'concurrent closes must share one backend close');
		await harness.writer.close();
		assert.equal(harness.closes(), 1, 'a finalized writer stays idempotently closed');
	});
}

function pcmChunk(): Record<string, unknown> & {
	readonly frames: number;
	readonly channelCount: number;
	readonly sampleRate: number;
	readonly chunkFrames: number;
} {
	const payload = Float32Array.of(0.25, -0.5);
	return {
		encoding: PCM_ENCODING_RAW_F32LE,
		payload: payload.buffer,
		pcmCrc32: crc32(new Uint8Array(payload.buffer)),
		frames: 2,
		channelCount: 1,
		sampleRate: 48_000,
		chunkFrames: 2,
	};
}

function unavailableSyncWorker(): OpfsSyncStoragePort {
	return {
		async initialize() { return false; },
		async read() { throw new Error('unavailable'); },
		async snapshot() { throw new Error('unavailable'); },
		async openWriter() { throw new Error('unavailable'); },
		async remove() { throw new Error('unavailable'); },
		close() {},
	};
}

async function settleMicrotasks(): Promise<void> {
	for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 20 && !predicate(); attempt += 1) await Promise.resolve();
	assert.equal(predicate(), true, 'expected the PCM write to reach its backend');
}

test('asynchronous PCM abort reports a stream failure after removing its file', async () => {
	const failure = new Error('OPFS stream abort failed');
	let removals = 0;
	let present = false;
	const directory = {
		async getFileHandle(_path: string, options: { create?: boolean } = {}) {
			if (!present && !options.create) throw new DOMException('missing', 'NotFoundError');
			present = true;
			return {
				async createWritable() {
					return { async abort() { throw failure; } };
				},
			};
		},
		async removeEntry() { present = false; removals++; },
	};
	const repository = new OpfsRepository({
		preferOpfs: true, syncWorkerClient: null,
		opfsRoot: { getDirectoryHandle: async () => directory } as unknown as FileSystemDirectoryHandle,
	});
	const writer = await repository.createPcmWriter('broken-abort');
	assert.ok(writer);
	await assert.rejects(writer.abort(), failure);
	assert.equal(removals, 1);
});

test('an OPFS discard prevents a later close from reporting a finalized container', async () => {
	const writer = syncPcmWriter('discarded.scpcm', {
		async write() {}, async close() {}, async abort() {},
	}, { sampleRate: 48_000, chunkFrames: 2 }, () => undefined, async () => undefined);
	await writer.write(pcmChunk());
	await writer.abort();
	await assert.rejects(writer.close(), /discard|abort|closed/u);
});

test('overlapping OPFS discards settle one handle release and one file removal', async () => {
	let aborts = 0;
	let removals = 0;
	const writer = syncPcmWriter('discarded-twice.scpcm', {
		async write() {}, async close() {}, async abort() { aborts++; },
	}, { sampleRate: 48_000, chunkFrames: 2 }, () => undefined, async () => { removals++; });
	await Promise.all([writer.abort(), writer.abort()]);
	assert.deepEqual({ aborts, removals }, { aborts: 1, removals: 1 });
});

test('a failed OPFS handle release still attempts removal of its exact staged path', async () => {
	const failure = new Error('underlying abort failed');
	let removals = 0;
	const writer = syncPcmWriter('release-failed.scpcm', {
		async write() {}, async close() {}, async abort() { throw failure; },
	}, { sampleRate: 48_000, chunkFrames: 2 }, () => undefined, async () => { removals++; });
	await assert.rejects(writer.abort(), (error: unknown) => error === failure);
	assert.equal(removals, 1);
});

test('OPFS discard can retry a failed path removal without releasing the handle twice', async () => {
	const failure = new Error('OPFS remove failed');
	let aborts = 0;
	let removals = 0;
	const writer = syncPcmWriter('retry-remove.scpcm', {
		async write() {}, async close() {}, async abort() { aborts++; },
	}, { sampleRate: 48_000, chunkFrames: 2 }, () => undefined, async () => {
		removals++;
		if (removals === 1) throw failure;
	});
	await assert.rejects(writer.abort(), (error: unknown) => error === failure);
	await assert.rejects(writer.close(), /closed/u);
	await writer.abort();
	assert.deepEqual({ aborts, removals }, { aborts: 1, removals: 2 });
});
