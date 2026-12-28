/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { MediaAssetStagingRepository } from '../src/common/editor/storage/media-asset-staging-repository.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { PcmRepository } from '../src/common/editor/storage/pcm-repository.ts';
import { SourceReadRepository } from '../src/common/editor/storage/source-read-repository.ts';
import { SourceRecordRepository } from '../src/common/editor/storage/source-record-repository.ts';
import { SourceWriteRepository } from '../src/common/editor/storage/source-write-repository.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { InstrumentedKeyRange } from './helpers/instrumented-indexeddb-keys.ts';
import { sourceRecord } from './helpers/owned-source-read-session-fixture.ts';

const CHUNK_COUNT = 19;
const TOP_INDICES = [0, 2, 4, 7, 8, 11];
const MIDDLE_INDICES = [0, 1, 3, 4, 7, 9, 10, 12, 16, 18];
const TOP_SAMPLE = -0.75;
const MIDDLE_SAMPLE = -0.25;
const BASE_SAMPLE = 0.125;

for (const backend of ['memory', 'indexeddb'] as const) {
	for (const access of ['direct', 'session'] as const) {
		test(`${backend} ${access} PCM rejects a missing edited chunk before returning older audio`, async (context) => {
			const fixture = await storageFixture(context, backend);
			const live = access === 'session' ? await fixture.reader.openSession('top') : null;
			if (access === 'session') assert.ok(live);
			context.after(async () => { await live?.release(); });
			const read = (index: number) => live ? live.chunk(index) : fixture.reader.chunk('top', index);
			assert.equal((await read(7)).channels[0]?.[0], TOP_SAMPLE);
			await fixture.records.deleteChunksFrom('top', 7);
			await assert.rejects(read(7), /missing stored replacement chunks/iu);
		});
	}
	test(`${backend} newly published COW detects shifted chunk indices even at the declared row count`, async (context) => {
		const fixture = await storageFixture(context, backend);
		const source = await fixture.writer.writeDerived('edited', 'base', [{ index: 7, channels: [Float32Array.of(TOP_SAMPLE)] }]);
		assert.ok(source.sourceToken);
		await fixture.records.deleteChunksFrom(source.sourceToken, 7);
		await fixture.putChunk(source.sourceToken, 8, TOP_SAMPLE);
		await assert.rejects(fixture.reader.chunk('edited', 7), /missing stored replacement chunks/iu);
		await assert.rejects(fixture.reader.chunk('edited', 8), /extra stored replacement chunks/iu);
		await assert.rejects(async () => { for await (const _chunk of fixture.reader.chunks('edited')) { /* Verify the full sequence. */ } },
			/missing stored replacement chunks|extra stored replacement chunks/iu);
	});
}

test('ordered memory COW reads copy only the winning payloads and keep them detached', async (context) => {
	const fixture = await storageFixture(context, 'memory');
	await consume(fixture.reader);
	assert.deepEqual(fixture.copied, winnerKeys());

	const reopened = await fixture.records.chunk('top', 0);
	assert.ok(reopened?.payload instanceof ArrayBuffer);
	assert.equal(new Float32Array(reopened.payload)[0], TOP_SAMPLE);
});

test('ordered IndexedDB COW reads materialize only the winning payloads across bounded pages', async (context) => {
	const fixture = await storageFixture(context, 'indexeddb');
	await consume(fixture.reader, () => { assert.equal(fixture.indexedDB.stats.activeTransactions, 0); });

	const { cursorRequests, getRequests, keyCursorRequests } = fixture.indexedDB.stats;
	assert.deepEqual(
		cursorRequests.filter(({ store }) => store === 'sourceChunks').map(({ delivered }) => delivered),
		[],
		'covered and winning chunks are enumerated by key',
	);
	assert.deepEqual(getRequests.filter(({ store }) => store === 'sourceChunks').map(({ key }) => key), winnerKeys());
	assert.ok(keyCursorRequests.filter(({ store, index }) => store === 'sourceChunks' && index !== null).length > 3);
});

test('ordered IndexedDB COW keeps legacy rows that are absent from a geometry index', async (context) => {
	const fixture = await storageFixture(context, 'indexeddb');
	const key = chunkKey('middle', 1);
	fixture.indexedDB.seedRecord(fixture.name, 'sourceChunks', {
		key, sourceToken: 'middle', index: 1, frames: true, payload: Float32Array.of(MIDDLE_SAMPLE).buffer,
	});
	await consume(fixture.reader);
	assert.equal(fixture.indexedDB.stats.activeTransactions, 0);
});

test('ordered IndexedDB COW still rejects a missing base extent hidden by an overlay', async (context) => {
	const fixture = await storageFixture(context, 'indexeddb');
	await fixture.records.deleteChunksFrom('base', CHUNK_COUNT - 1);
	const stream = fixture.reader.chunks('top');
	for (let index = 0; index < CHUNK_COUNT - 1; index++) assert.equal((await stream.next()).done, false);
	await assert.rejects(stream.next(), /chunk count|beyond/u);
	assert.equal(fixture.indexedDB.stats.activeTransactions, 0);
});

test('ordered IndexedDB COW rejects a chunk changed after its geometry was read', async (context) => {
	const fixture = await storageFixture(context, 'indexeddb');
	const key = chunkKey('top', 0);
	fixture.indexedDB.onNextGetForStore('sourceChunks', () => {
		fixture.indexedDB.seedRecord(fixture.name, 'sourceChunks', {
			key, sourceToken: 'top', index: 0, frames: 2, payload: Float32Array.of(0, 0).buffer,
		});
	});
	await assert.rejects(fixture.reader.chunks('top').next(), /changed after geometry/u);
	assert.equal(fixture.indexedDB.stats.activeTransactions, 0);
});

test('cancellation during an IndexedDB winner read releases its transaction before rejecting', async (context) => {
	const fixture = await storageFixture(context, 'indexeddb');
	const controller = new AbortController();
	const reason = new Error('Cancel the selected PCM read.');
	fixture.indexedDB.onNextGetForStore('sourceChunks', () => { controller.abort(reason); });
	const stream = fixture.reader.chunks('top', { signal: controller.signal });
	await assert.rejects(stream.next(), error => error === reason);
	assert.equal(fixture.indexedDB.stats.activeTransactions, 0);
});

test('an aborted ordered PCM stream does not open a new geometry or value page', async context => {
	const fixture = await storageFixture(context, 'indexeddb');
	const controller = new AbortController(), reason = new Error('Stop before reading the next PCM page');
	const stream = fixture.reader.chunks('base', { signal: controller.signal });
	// Consume one complete existing eight-chunk page.
	for (let index = 0; index < 8; index += 1) assert.equal((await stream.next()).done, false);
	const prior = fixture.indexedDB.stats.cursorRequests.length;
	assert.ok(prior > 0);
	controller.abort(reason);
	await assert.rejects(stream.next(), error => error === reason);
	assert.equal(fixture.indexedDB.stats.cursorRequests.length, prior);
	assert.equal(fixture.indexedDB.stats.activeTransactions, 0);
});

test('ordered COW validates a covered replacement extent before loading the newest payload', async context => {
	const fixture = await storageFixture(context, 'indexeddb');
	const key = chunkKey('middle', 0);
	fixture.indexedDB.seedRecord(fixture.name, 'sourceChunks', {
		key, sourceToken: 'middle', index: 0, frames: 2, payload: Float32Array.of(MIDDLE_SAMPLE, MIDDLE_SAMPLE).buffer,
	});
	const stream = fixture.reader.chunks('top');
	try {
		await assert.rejects(stream.next(), /wrong frame count/u);
		assert.equal(fixture.indexedDB.stats.getRequests.filter(({ store }) => store === 'sourceChunks').length, 0);
	} finally { await stream.return(undefined); }
});

test('flattening refuses a covered stored extent and reclaims the staged replacements', async context => {
	const fixture = await storageFixture(context, 'indexeddb');
	const parent = await extendAncestry(fixture, 0.5);
	const key = chunkKey('middle', 0);
	fixture.indexedDB.seedRecord(fixture.name, 'sourceChunks', {
		key, sourceToken: 'middle', index: 0, frames: 2, payload: Float32Array.of(MIDDLE_SAMPLE, MIDDLE_SAMPLE).buffer,
	});
	const before = fixture.indexedDB.recordCount(fixture.name, 'sourceChunks');
	await assert.rejects(fixture.writer.writeDerived('invalid-flattened', parent, [
		{ index: 1, channels: [Float32Array.of(0.75)] },
	]), /incompatible PCM geometry/u);
	assert.equal(await fixture.records.getMetadata('invalid-flattened'), null);
	assert.equal(fixture.indexedDB.recordCount(fixture.name, 'sourceChunks'), before);
	assert.ok(fixture.indexedDB.stats.getRequests.every(({ store, key: requested }) => store !== 'sourceChunks' || requested !== key));
});

test('Speed mode keeps paged value reads for ordered IndexedDB COW', async (context) => {
	const fixture = await storageFixture(context, 'indexeddb');
	fixture.pcm.setOptimizationMode('speed');
	await consume(fixture.reader);

	const { cursorRequests, getRequests, keyCursorRequests } = fixture.indexedDB.stats;
	assert.ok(cursorRequests.filter(({ store }) => store === 'sourceChunks').length > 1);
	assert.equal(keyCursorRequests.filter(({ store }) => store === 'sourceChunks').length, 0);
	assert.equal(getRequests.filter(({ store }) => store === 'sourceChunks').length, 0);
});

test('ordinary IndexedDB PCM keeps the paged value cursor when every chunk is needed', async (context) => {
	const fixture = await storageFixture(context, 'indexeddb');
	const samples: number[] = [];
	for await (const chunk of fixture.reader.chunks('base')) samples.push(...chunk.channels[0]!);
	assert.deepEqual(samples, Array<number>(CHUNK_COUNT).fill(BASE_SAMPLE));
	const { cursorRequests, getRequests, keyCursorRequests } = fixture.indexedDB.stats;
	assert.ok(cursorRequests.filter(({ store }) => store === 'sourceChunks').length > 1);
	assert.equal(keyCursorRequests.filter(({ store }) => store === 'sourceChunks').length, 0);
	assert.equal(getRequests.filter(({ store }) => store === 'sourceChunks').length, 0);
});

for (const backend of ['memory', 'indexeddb'] as const) {
	test(`flattening a long ${backend} overlay ancestry loads only the inherited winners`, async (context) => {
		const fixture = await storageFixture(context, backend);
		const inheritedSample = 0.5;
		const parent = await extendAncestry(fixture, inheritedSample);
		const authoredSample = 0.75;
		const flattened = await fixture.writer.writeDerived('flattened', parent, [
			{ index: 1, channels: [Float32Array.of(authoredSample)] },
		]);
		assert.equal(flattened.baseSourceId, 'base');
		assert.equal(flattened.overrideChunkCount, 13);
		const inherited = [
			chunkKey(parent, 0),
			...winnerKeys().slice(2).filter(key => !key.startsWith('base:')),
		];
		if (backend === 'memory') assert.deepEqual([...fixture.copied].sort(), inherited.sort());
		else {
			const { getRequests, cursorRequests } = fixture.indexedDB.stats;
			assert.deepEqual(getRequests.filter(({ store }) => store === 'sourceChunks').map(({ key }) => key).sort(), inherited.sort());
			assert.equal(cursorRequests.filter(({ store }) => store === 'sourceChunks').length, 0);
		}
		const samples: number[] = [];
		for await (const chunk of fixture.reader.chunks('flattened')) samples.push(...chunk.channels[0]!);
		assert.deepEqual(samples, Array.from({ length: CHUNK_COUNT }, (_, index) =>
			index === 0 ? inheritedSample : index === 1 ? authoredSample
				: TOP_INDICES.includes(index) ? TOP_SAMPLE : MIDDLE_INDICES.includes(index) ? MIDDLE_SAMPLE : BASE_SAMPLE));
	});
}

async function extendAncestry(fixture: Awaited<ReturnType<typeof storageFixture>>, sample: number): Promise<string> {
	let parent = 'top';
	for (let layer = 0; layer < 13; layer += 1) {
		const source = `extra-${String(layer)}`;
		await fixture.records.putMetadata(sourceRecord(source, source, {
			storage: 'copy-on-write', baseSourceId: parent,
			chunkCount: CHUNK_COUNT, frameCount: CHUNK_COUNT, frameLength: CHUNK_COUNT, overrideChunkCount: 1,
		}));
		await fixture.putChunk(source, 0, sample);
		parent = source;
	}
	return parent;
}

async function storageFixture(context: TestContext, backend: 'indexeddb' | 'memory') {
	const name = `ordered-pcm-${crypto.randomUUID()}`;
	const indexedDB = createInstrumentedIndexedDB();
	if (backend === 'indexeddb') {
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
		Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: InstrumentedKeyRange });
		context.after(() => {
			if (previous) Object.defineProperty(globalThis, 'IDBKeyRange', previous);
			else Reflect.deleteProperty(globalThis, 'IDBKeyRange');
		});
	}
	const database = backend === 'indexeddb' ? await openDatabase(indexedDB as unknown as IDBFactory, name) : null;
	context.after(() => { database?.close(); });
	const memory = getMemoryDatabase(name);
	const port = { memory, database: async () => database };
	const records = new SourceRecordRepository(port);
	const extents = { chunkCount: CHUNK_COUNT, frameCount: CHUNK_COUNT, frameLength: CHUNK_COUNT };
	for (const source of [
		sourceRecord('top', 'top', { ...extents, storage: 'copy-on-write', baseSourceId: 'middle', overrideChunkCount: TOP_INDICES.length }),
		sourceRecord('middle', 'middle', { ...extents, storage: 'copy-on-write', baseSourceId: 'base', overrideChunkCount: MIDDLE_INDICES.length }),
		sourceRecord('base', 'base', extents),
	]) await records.putMetadata(source);
	const copied: string[] = [];
	async function putChunk(token: string, index: number, sample: number): Promise<void> {
		const key = chunkKey(token, index);
		const payload = Float32Array.of(sample).buffer;
		const record = { key, sourceToken: token, index, frames: 1, payload };
		if (database) await records.writeChunk(record);
		else {
			const slice = payload.slice.bind(payload);
			Object.defineProperty(payload, 'slice', { value(start = 0, end?: number) {
				copied.push(key);
				return slice(start, end);
			} });
			memory.sourceChunks.set(key, record);
		}
	}
	for (const { token, indices, sample } of [
		{ token: 'top', indices: TOP_INDICES, sample: TOP_SAMPLE },
		{ token: 'middle', indices: MIDDLE_INDICES, sample: MIDDLE_SAMPLE },
		{ token: 'base', indices: Array.from({ length: CHUNK_COUNT }, (_, index) => index), sample: BASE_SAMPLE },
	]) {
		for (const index of indices) await putChunk(token, index, sample);
	}
	const pcm = new PcmRepository();
	context.mock.method(pcm, 'encode', async (payload: unknown) => {
		assert.ok(payload instanceof ArrayBuffer);
		return { payload, encoding: 'raw-f32', pcmCrc32: 0, storedBytes: payload.byteLength, uncompressedBytes: payload.byteLength };
	});
	context.mock.method(pcm, 'decodeRecord', async (record: Readonly<Record<string, unknown>>) => {
		const payload: unknown = Array.isArray(record.channels) ? record.channels[0] : record.payload;
		assert.ok(payload instanceof ArrayBuffer);
		return { index: Number(record.index), frames: Number(record.frames), channels: [new Float32Array(payload)] };
	});
	const reader = new SourceReadRepository({ records, opfs: {} as never, pcm });
	const writer = new SourceWriteRepository({
		records, staging: new MediaAssetStagingRepository(port), pcm, database: port.database, opfs: {} as never,
		deleteStoredSource: (source) => records.deleteChunks(source.sourceToken),
	});
	return { name, reader, writer, records, copied, indexedDB, putChunk, pcm };
}

async function consume(reader: SourceReadRepository, onChunk?: () => void): Promise<void> {
	const samples: number[] = [];
	for await (const chunk of reader.chunks('top')) {
		onChunk?.();
		const channel = chunk.channels[0]!;
		samples.push(...channel);
		channel.fill(0);
	}
	assert.deepEqual(samples, Array.from({ length: CHUNK_COUNT }, (_, index) =>
		TOP_INDICES.includes(index) ? TOP_SAMPLE : MIDDLE_INDICES.includes(index) ? MIDDLE_SAMPLE : BASE_SAMPLE));
}

function winnerKeys(): string[] {
	return Array.from({ length: CHUNK_COUNT }, (_, index) =>
		chunkKey(TOP_INDICES.includes(index) ? 'top' : MIDDLE_INDICES.includes(index) ? 'middle' : 'base', index));
}

function chunkKey(token: string, index: number): string {
	return `${token}:${String(index).padStart(10, '0')}`;
}
