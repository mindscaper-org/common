/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { OpfsRepository } from '../src/common/editor/storage/opfs-repository.ts';
import { boundedPositionalReadConcurrency, createOpfsPcmReadView } from '../src/common/editor/storage/opfs-pcm-read-view.ts';
import { OpfsSyncRepositoryBridge } from '../src/common/editor/storage/opfs-sync-repository-bridge.ts';
import { PcmRepository } from '../src/common/editor/storage/pcm-repository.ts';
import {
	createPcmContainerFooter, createPcmContainerHeader, createPcmContainerIndex, PCM_CONTAINER_CODEC_RAW, PCM_CONTAINER_HEADER_BYTES,
} from '../src/common/editor/wavpack/container.js';
import { crc32 } from '../src/common/editor/wavpack/pcm.js';
import { deferred, settle } from './helpers/async-test-control.ts';
import { MemorySyncWorker, workerOnlyRoot } from './helpers/memory-opfs-sync-worker.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';
import { byteViewOf } from '../src/common/foundation/data-view.ts';

const operation = 'canonical-pcm-chunk-read';
const samples = Float32Array.of(0.25, -0.5);

test('the OPFS PCM index keeps recently used paths and evicts the oldest settled path', async () => {
	const { opfs, worker, open } = setup();
	try {
		for (let index = 0; index < 64; index++) await open(`audio-${index}`);
		await open('audio-0');
		await open('audio-64');
		worker.calls.length = 0;
		await open('audio-0');
		await open('audio-1');
		assert.deepEqual(headerPaths(worker), ['audio-1']);
	} finally { opfs.close(); }
});

test('the OPFS PCM index bounds its total packet entries across large sources', async () => {
	const { opfs, worker, open } = setup(new MemorySyncWorker(), 1024);
	try {
		for (let index = 0; index <= 32; index++) await open(`long-${index}`);
		worker.calls.length = 0;
		await open('long-32');
		await open('long-0');
		assert.deepEqual(headerPaths(worker), ['long-0']);
	} finally { opfs.close(); }
});

test('an oversized PCM index can be read twice without displacing small cached sources', async () => {
	const { opfs, worker, open, codec } = setup();
	try {
		await open('small');
		const large = container(32_769);
		worker.files.set('large', large.bytes);
		const largeSource = { ...large.geometry, path: 'large', sourceToken: 'large' };
		worker.calls.length = 0;
		for (let index = 0; index < 2; index++) {
			assert.deepEqual((await opfs.readPcmContainerChunk(largeSource, 0, codec)).channels[0], samples);
		}
		await open('small');
		assert.deepEqual(headerPaths(worker), ['large', 'large']);
	} finally { opfs.close(); }
});

test('an active positional PCM view survives eviction of its cached index', async () => {
	const { opfs, worker, source, codec, open } = setup();
	try {
		await open('playing');
		const view = await opfs.openPcmContainerReadView(source('playing'), codec);
		assert.ok(view);
		try {
			for (let index = 0; index < 64; index++) await open(`other-${index}`);
			worker.calls.length = 0;
			assert.deepEqual((await view.chunk(0)).channels[0], samples);
			assert.deepEqual(headerPaths(worker), []);
			await open('playing');
			assert.deepEqual(headerPaths(worker), ['playing']);
		} finally { await view.release(); }
	} finally { opfs.close(); }
});

test('settled index evictions cannot cause another parse of an already pending source', async () => {
	const worker = new HeldRangeWorker(PCM_CONTAINER_HEADER_BYTES);
	const { opfs, source, codec, open, install } = setup(worker);
	install('pending');
	try {
		const first = opfs.readPcmContainerChunk(source('pending'), 0, codec);
		void first.catch(() => undefined);
		await worker.entered.promise;
		for (let index = 0; index <= 64; index++) await open(`other-${index}`);
		const peer = opfs.readPcmContainerChunk(source('pending'), 0, codec);
		void peer.catch(() => undefined);
		await settle();
		worker.resume.resolve();
		assert.deepEqual((await Promise.all([first, peer])).map(chunk => chunk.channels[0]), [samples, samples]);
		assert.equal(headerPaths(worker).filter(path => path === 'pending').length, 1);
	} finally { worker.resume.resolve(); opfs.close(); }
});

test('clearing the cache does not cancel active index reads or retain their late completions', async () => {
	const worker = new HeldRangeWorker(PCM_CONTAINER_HEADER_BYTES);
	const { opfs, source, codec, open, install } = setup(worker);
	install('pending');
	try {
		const first = opfs.readPcmContainerChunk(source('pending'), 0, codec);
		void first.catch(() => undefined);
		await worker.entered.promise;
		opfs.clearCache();
		worker.resume.resolve();
		assert.deepEqual((await first).channels[0], samples);
		worker.calls.length = 0;
		await open('pending');
		assert.deepEqual(headerPaths(worker), ['pending']);
	} finally { worker.resume.resolve(); opfs.close(); }
});

test('same-sized async OPFS replacements with a new file timestamp reopen the current index', async () => {
	const first = container();
	const replacementSamples = Float32Array.of(-0.75, 0.125);
	const replacement = container(1, replacementSamples);
	const name = 'current.scpcm';
	let file = new File([first.bytes], name, { lastModified: 1 });
	const opfs = new OpfsRepository({ preferOpfs: true, syncWorkerClient: null, opfsRoot: {
		async getDirectoryHandle() {
			return { async getFileHandle() { return { async getFile() { return file; } }; } };
		},
	} as unknown as FileSystemDirectoryHandle });
	const pcm = new PcmRepository();
	const decode = pcm.decodeRecord.bind(pcm);
	const source = { ...first.geometry, path: name, sourceToken: 'same-token' };
	try {
		const length = file.size;
		assert.deepEqual((await opfs.readPcmContainerChunk(source, 0, decode)).channels[0], samples);
		file = new File([replacement.bytes], name, { lastModified: 2 });
		assert.equal(file.size, length);
		assert.deepEqual((await opfs.readPcmContainerChunk(source, 0, decode)).channels[0], replacementSamples);
	} finally { opfs.close(); }
});

test('reopened views reuse the positional concurrency limit of their immutable packet index', async () => {
	let inspected = 0;
	const entry = Object.freeze({ index: 0, offset: PCM_CONTAINER_HEADER_BYTES, frames: 2, codec: 0, pcmCrc32: 0,
		get length() { inspected++; return 8; },
	});
	const index = Object.freeze({ entries: Object.freeze(createFixtureArray(64, () => entry)) });
	const file = new Blob();
	const pcm = new PcmRepository();
	const bytes = pcm.decodeRecord.bind(pcm);
	for (let attempt = 0; attempt < 5; attempt++) {
		const view = createOpfsPcmReadView(file, index, { channelCount: 1 }, bytes);
		assert.equal(view.maximumConcurrentReads, 2);
		await view.release();
	}
	assert.equal(inspected, 64);
});

test('positional concurrency stops scanning once one packet requires serial reads', () => {
	let unwanted = 0;
	const wide = { index: 0, frames: 65_536, codec: 0, pcmCrc32: 0, length: 32 * 1024 ** 2 };
	const small = { index: 1, frames: 2, codec: 0, pcmCrc32: 0, get length() { unwanted++; return 8; } };
	assert.equal(boundedPositionalReadConcurrency([wide, small], 2), 1);
	assert.equal(unwanted, 0);
});

test('OPFS point reads and positional views refuse invalid indexes before native range reads', async () => {
	const { opfs, worker, codec, source, open } = setup();
	try {
		await open('audio');
		const view = await opfs.openPcmContainerReadView(source('audio'), codec);
		assert.ok(view);
		try {
			worker.calls.length = 0;
			for (const index of [-1, 0.5, '0' as unknown as number]) {
				await assert.rejects(opfs.readPcmContainerChunk(source('audio'), index, codec), RangeError);
				await assert.rejects(view.chunk(index), RangeError);
			}
			assert.deepEqual(worker.calls, []);
		} finally { await view.release(); }
	} finally { opfs.close(); }
});

test('OPFS point, ordered, and positional reads recover omitted PCM facts from the verified header', async () => {
	const { opfs, source, codec, open } = setup(new MemorySyncWorker(), 1, 44_100);
	try {
		await open('audio');
		const metadata = { ...source('audio'), channelCount: undefined, sampleRate: undefined };
		const observed: unknown[][] = [];
		const decode: typeof codec = (record, stored, signal, priority) => {
			observed.push([stored.channelCount, stored.sampleRate]);
			return codec(record, stored, signal, priority);
		};
		assert.deepEqual((await opfs.readPcmContainerChunk(metadata, 0, decode)).channels[0], samples);
		const ordered = [];
		for await (const chunk of opfs.readPcmContainerChunks(metadata, decode)) ordered.push(chunk.channels[0]);
		assert.deepEqual(ordered, [samples]);
		const view = await opfs.openPcmContainerReadView(metadata, decode);
		assert.ok(view);
		try { assert.deepEqual((await view.chunk(0)).channels[0], samples); }
		finally { await view.release(); }
		assert.deepEqual(observed, [[1, 44_100], [1, 44_100], [1, 44_100]]);
	} finally { opfs.close(); }
});

test('cancellation while OPFS initializes refuses the size probe', async () => {
	const entered = deferred<void>();
	const resume = deferred<void>();
	const controller = new AbortController();
	const reason = new Error('Cancel before OPFS initializes');
	const worker = new class extends MemorySyncWorker {
		override async initialize(directory: FileSystemDirectoryHandle): Promise<boolean> {
			entered.resolve();
			await resume.promise;
			return super.initialize(directory);
		}
	}();
	worker.files.set('source', Uint8Array.of(9));
	const bridge = new OpfsSyncRepositoryBridge({ client: worker });
	const directory = await workerOnlyRoot().getDirectoryHandle('fixture');
	try {
		const read = bridge.readable(directory, operation, 'source', controller.signal);
		void read.catch(() => undefined);
		await entered.promise;
		controller.abort(reason);
		resume.resolve();
		await assert.rejects(read, error => error === reason);
		assert.ok(!worker.calls.some(call => call.type === 'read'));
	} finally { resume.resolve(); bridge.close(); }
});

test('a size probe finishing after OPFS cancellation cannot publish a readable view', async () => {
	const worker = new HeldRangeWorker(0);
	worker.files.set('source', Uint8Array.of(5));
	const controller = new AbortController();
	const reason = new Error('Cancel the pending OPFS size probe');
	const bridge = new OpfsSyncRepositoryBridge({ client: worker });
	const directory = await workerOnlyRoot().getDirectoryHandle('fixture');
	try {
		const read = bridge.readable(directory, operation, 'source', controller.signal);
		void read.catch(() => undefined);
		await worker.entered.promise;
		controller.abort(reason);
		worker.resume.resolve();
		await assert.rejects(read, error => error === reason);
	} finally { worker.resume.resolve(); bridge.close(); }
});

test('a withdrawn positional admission cannot publish a view after its shared index settles', async () => {
	const worker = new HeldRangeWorker(PCM_CONTAINER_HEADER_BYTES);
	const { opfs, source, codec, install } = setup(worker);
	const controller = new AbortController();
	const reason = new Error('Cancel only the held PCM view admission');
	install('source');
	try {
		const view = opfs.openPcmContainerReadView(source('source'), codec, controller.signal);
		void view.catch(() => undefined);
		await worker.entered.promise;
		const healthy = opfs.readPcmContainerChunk(source('source'), 0, codec);
		controller.abort(reason);
		worker.resume.resolve();
		try {
			await assert.rejects(view, error => error === reason);
		} finally {
			await (await view.catch(() => null))?.release();
			assert.deepEqual((await healthy).channels[0], samples);
		}
		assert.deepEqual(headerPaths(worker), ['source']);
	} finally { worker.resume.resolve(); opfs.close(); }
});

test('an OPFS point read joins a pending decoder and preserves request cancellation', async () => {
	const { opfs, open, source, codec } = setup();
	const entered = deferred<void>(), resume = deferred<void>();
	const controller = new AbortController();
	const reason = new Error('Cancel PCM after the body enters the decoder');
	try {
		await open('source');
		const reading = opfs.readPcmContainerChunk(source('source'), 0, async (...args) => {
			const chunk = await codec(...args);
			entered.resolve();
			await resume.promise;
			return chunk;
		}, controller.signal);
		void reading.catch(() => undefined);
		await entered.promise;
		controller.abort(reason);
		resume.resolve();
		await assert.rejects(reading, error => error === reason);
	} finally { resume.resolve(); opfs.close(); }
});

class HeldRangeWorker extends MemorySyncWorker {
	readonly entered = deferred<void>();
	readonly resume = deferred<void>();
	readonly #length: number;
	#held = false;

	constructor(length: number) {
		super();
		this.#length = length;
	}

	override async read(...args: Parameters<MemorySyncWorker['read']>): ReturnType<MemorySyncWorker['read']> {
		if (!this.#held && args[2].length === this.#length) {
			this.#held = true;
			this.entered.resolve();
			await this.resume.promise;
		}
		return super.read(...args);
	}
}

function setup(worker = new MemorySyncWorker(), count = 1, sampleRate = 48_000) {
	const opfs = new OpfsRepository({ preferOpfs: true, opfsRoot: workerOnlyRoot(), syncWorkerClient: worker });
	const fixture = container(count, samples, sampleRate);
	const pcm = new PcmRepository();
	const decode = pcm.decodeRecord.bind(pcm);
	const source = (path: string) => ({ ...fixture.geometry, path, sourceToken: path });
	const install = (path: string): void => { worker.files.set(path, fixture.bytes); };
	const open = async (path: string): Promise<void> => {
		install(path);
		assert.deepEqual((await opfs.readPcmContainerChunk(source(path), 0, decode)).channels[0], samples);
	};
	return { opfs, worker, codec: decode, source, install, open };
}

function container(chunkCount = 1, pcm = samples, sampleRate = 48_000) {
	const chunkFrames = pcm.length;
	const geometry = { storage: 'opfs-pcm-v1', channelCount: 1, sampleRate, chunkFrames, chunkCount, frameCount: chunkCount * chunkFrames };
	const header = createPcmContainerHeader({ ...geometry, flags: 0 });
	const body = byteViewOf(pcm);
	const pcmCrc32 = crc32(body);
	const index = createPcmContainerIndex(createFixtureArray(chunkCount, (at) => ({
		offset: header.byteLength + at * body.byteLength, length: body.byteLength, frames: chunkFrames, codec: PCM_CONTAINER_CODEC_RAW, pcmCrc32,
	})));
	const indexOffset = header.byteLength + chunkCount * body.byteLength;
	const footer = createPcmContainerFooter({ chunkCount, indexOffset, indexCrc32: crc32(index) });
	const bytes = new Uint8Array(indexOffset + index.byteLength + footer.byteLength);
	bytes.set(header);
	for (let at = 0; at < chunkCount; at++) bytes.set(body, header.byteLength + at * body.byteLength);
	bytes.set(index, indexOffset);
	bytes.set(footer, indexOffset + index.byteLength);
	return { geometry, bytes };
}

function headerPaths(worker: MemorySyncWorker): (string | undefined)[] {
	return worker.calls.filter(call => call.offset === 0 && call.length === PCM_CONTAINER_HEADER_BYTES).map(call => call.path);
}

test('incompatible source metadata stops native OPFS reads at the relevant admission phase', async () => {
	const { opfs, worker, source, codec, install } = setup(new MemorySyncWorker(), 512);
	install('source');
	const stored = source('source');
	try {
		for (const [metadata, readLengths] of [
			[{ channelCount: 2 }, [32]],
			[{ sampleRate: 44_100 }, [32]],
			[{ chunkFrames: 1 }, [32]],
			[{ chunkCount: 513 }, [32, 32]],
			[{ frameCount: 2 }, [32, 32]],
		] as const) {
			worker.calls.length = 0;
			await assert.rejects(opfs.readPcmContainerChunk({ ...stored, ...metadata }, 0, codec),
				{ code: 'PCM_CONTAINER_GEOMETRY' });
			assert.deepEqual(worker.calls.flatMap(call => call.length ? [call.length] : []), readLengths);
		}
		assert.deepEqual((await opfs.readPcmContainerChunk(stored, 0, codec)).channels[0], samples);
	} finally { opfs.close(); }
});

test('an OPFS reader with mismatched metadata cannot poison a compatible pending reader', async () => {
	const worker = new HeldRangeWorker(PCM_CONTAINER_HEADER_BYTES);
	const { opfs, source, codec, install } = setup(worker);
	install('source');
	try {
		const rejected = assert.rejects(opfs.readPcmContainerChunk({ ...source('source'), sampleRate: 1 }, 0, codec),
			{ code: 'PCM_CONTAINER_GEOMETRY' });
		await worker.entered.promise;
		const healthy = opfs.readPcmContainerChunk(source('source'), 0, codec);
		void healthy.catch(() => undefined);
		await settle();
		worker.resume.resolve();
		await rejected;
		assert.deepEqual((await healthy).channels[0], samples);
		assert.deepEqual(headerPaths(worker), ['source']);
	} finally { worker.resume.resolve(); opfs.close(); }
});

test('a withdrawn OPFS reader joins an active header read and skips the next metadata range', async () => {
	const worker = new HeldRangeWorker(PCM_CONTAINER_HEADER_BYTES);
	const { opfs, source, codec, install } = setup(worker);
	const stop = new AbortController();
	const reason = new Error('Stop before reading more container metadata');
	install('source');
	try {
		const rejected = assert.rejects(opfs.readPcmContainerChunk(source('source'), 0, codec, stop.signal),
			(error: unknown) => error === reason);
		await worker.entered.promise;
		stop.abort(reason);
		worker.resume.resolve();
		await rejected;
		assert.deepEqual(worker.calls.flatMap(call => call.length ? [call.length] : []), [32]);
		assert.deepEqual((await opfs.readPcmContainerChunk(source('source'), 0, codec)).channels[0], samples);
	} finally { worker.resume.resolve(); opfs.close(); }
});

test('all OPFS PCM paths pass the complete owned range through as an ArrayBuffer', async () => {
	const { opfs, source, codec, install } = setup();
	install('source');
	const inspect: typeof codec = (record, stored, signal, priority) => {
		assert.ok(record.payload instanceof ArrayBuffer);
		return codec(record, stored, signal, priority);
	};
	try {
		const stored = source('source');
		assert.deepEqual((await opfs.readPcmContainerChunk(stored, 0, inspect)).channels[0], samples);
		for await (const chunk of opfs.readPcmContainerChunks(stored, inspect)) assert.deepEqual(chunk.channels[0], samples);
		const view = await opfs.openPcmContainerReadView(stored, inspect);
		assert.ok(view);
		try { assert.deepEqual((await view.chunk(0)).channels[0], samples); }
		finally { await view.release(); }
	} finally { opfs.close(); }
});
