/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { SourceRecordRepository } from '../src/common/editor/storage/source-record-repository.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';
import { deferred as createTestDeferred } from './helpers/async-test-control.ts';

for (const backend of ['memory', 'indexeddb'] as const) test(`${backend} finds the newest COW owner in bounded coherent key queries and reads just its payload`, async (t) => {
	const name = `owner-query-${backend}-${crypto.randomUUID()}`;
	const database = backend === 'indexeddb' ? await openDatabase(createInstrumentedIndexedDB() as unknown as IDBFactory, name) : null;
	t.after(() => database?.close());
	const memory = getMemoryDatabase(name);
	const records = new SourceRecordRepository({ memory, database: async () => database });
	const tokens = createFixtureArray(100, (index) => `generation-${index}`);
	await records.writeChunk({ key: `${tokens[88]}:0000000003`, sourceToken: tokens[88]!, index: 3, payload: Uint8Array.of(1, 2, 3).buffer });
	await records.writeChunk({ key: `${tokens[99]}:0000000003`, sourceToken: tokens[99]!, index: 3, payload: Uint8Array.of(4).buffer });
	const transactions = database ? t.mock.method(database, 'transaction') : null;
	const presence = database ? null : t.mock.method(memory.sourceChunks, 'has');
	const padding = t.mock.method(String.prototype, 'padStart');
	const owner = await records.firstChunk(tokens, 3);
	const paddedIndices = padding.mock.calls.filter(({ arguments: [width, fill] }) => width === 10 && fill === '0');
	padding.mock.restore();
	assert.equal(paddedIndices.length, 1, 'a chunk index is formatted once across its entire owner inventory');
	assert.equal(owner?.ownerIndex, 88);
	assert.deepEqual(new Uint8Array(owner?.record.payload as ArrayBuffer), Uint8Array.of(1, 2, 3));
	if (transactions) assert.equal(transactions.mock.callCount(), 2, 'two <=64-key transactions instead of 89 serialized full-payload lookups');
	if (presence) assert.equal(presence.mock.callCount(), 89, 'memory stops at the first present owner');
	new Uint8Array(owner?.record.payload as ArrayBuffer).fill(9);
	assert.deepEqual(new Uint8Array((await records.chunk(tokens[88]!, 3))?.payload as ArrayBuffer), Uint8Array.of(1, 2, 3));
	assert.equal(await records.firstChunk(tokens, 4), null);
	// A freshly added newer record must never be hidden by an absence/owner memo.
	await records.writeChunk({ key: `${tokens[2]}:0000000003`, sourceToken: tokens[2]!, index: 3, payload: Uint8Array.of(5).buffer });
	assert.equal((await records.firstChunk(tokens, 3))?.ownerIndex, 2);
	await assert.rejects(records.firstChunk(createFixtureArray(4_095, () => 'token'), 0), /bounded|generation/iu);
});

test('a newest IndexedDB owner reads directly and older candidates remain key-probed', async (context) => {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `single-owner-query-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	context.after(() => database.close());
	const records = new SourceRecordRepository({ memory: getMemoryDatabase(name), database: async () => database });
	await records.writeChunk({ key: 'overlay:0000000003', sourceToken: 'overlay', index: 3, payload: Uint8Array.of(7).buffer });
	const failure = new DOMException('Owner key probe failed.', 'UnknownError');
	indexedDB.failNextGetKeyForStore('sourceChunks', failure);

	const owner = await records.firstChunk(['overlay'], 3);
	assert.equal(owner?.ownerIndex, 0);
	assert.deepEqual(new Uint8Array(owner?.record.payload as ArrayBuffer), Uint8Array.of(7));
	assert.equal(await records.firstChunk(['overlay'], 4), null);
	const newest = await records.firstChunk(['overlay', ...createFixtureArray(63, (index) => `older-${index}`)], 3);
	assert.equal(newest?.ownerIndex, 0);
	assert.deepEqual(new Uint8Array(newest?.record.payload as ArrayBuffer), Uint8Array.of(7));
	assert.equal(indexedDB.stats.getKeyRequests.length, 0);
	const last = await records.firstChunk(['newer-without-chunk', 'overlay'], 3);
	assert.equal(last?.ownerIndex, 1);
	assert.deepEqual(new Uint8Array(last?.record.payload as ArrayBuffer), Uint8Array.of(7));
	assert.equal(indexedDB.stats.getKeyRequests.length, 0);
	await assert.rejects(records.firstChunk(['newer-without-chunk', 'overlay', 'older-overlay'], 3), (error: unknown) => error === failure);
});

test('an aborted older-owner key search joins IndexedDB before reading any PCM payload', async context => {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `cancel-owner-query-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	context.after(() => database.close());
	const records = new SourceRecordRepository({ memory: getMemoryDatabase(name), database: async () => database });
	await records.writeChunk({ key: 'middle:0000000000', sourceToken: 'middle', index: 0, payload: Uint8Array.of(25).buffer });

	const controller = new AbortController(), reason = new Error('Cancel before opening the winning PCM');
	indexedDB.onNextGetKeyForStore('sourceChunks', () => controller.abort(reason));
	await assert.rejects(records.firstChunk(['top', 'middle', 'base'], 0, controller.signal), error => error === reason);
	const reads: readonly { store: string; returned: number }[] = indexedDB.stats.getRequests;
	assert.equal(reads.filter(read => read.store === 'sourceChunks' && read.returned > 0).length, 0);
	assert.equal(indexedDB.stats.activeTransactions, 0);
});

test('memory owner lookup stops building candidate keys when the newest row is present', async () => {
	const memory = getMemoryDatabase(`memory-owner-candidates-${crypto.randomUUID()}`);
	const records = new SourceRecordRepository({ memory, database: async () => null });
	await records.writeChunk({ key: 'generation-0:0000000000', sourceToken: 'generation-0', index: 0, payload: Uint8Array.of(11).buffer });
	const tokens = createFixtureArray(64, (index) => `generation-${index}`);
	let lastTokenReads = 0;
	const observed = new Proxy(tokens, {
		get(target, property, receiver) {
			if (property === '63') lastTokenReads += 1;
			return Reflect.get(target, property, receiver);
		},
	});
	const owner = await records.firstChunk(observed, 0);
	assert.equal(owner?.ownerIndex, 0);
	assert.deepEqual(new Uint8Array(owner?.record.payload as ArrayBuffer), Uint8Array.of(11));
	assert.equal(lastTokenReads, 1, 'bounds validation may inspect the older token, but a winning head needs no key for it');
});

for (const backend of ['memory', 'indexeddb'] as const) {
	test(`a ${backend} point read refuses a chunk with the wrong owner or index at its exact key`, async t => {
		const name = `point-owner-${backend}-${crypto.randomUUID()}`;
		const database = backend === 'indexeddb'
			? await openDatabase(createInstrumentedIndexedDB() as unknown as IDBFactory, name) : null;
		t.after(() => database?.close());
		const records = new SourceRecordRepository({ memory: getMemoryDatabase(name), database: async () => database });
		const key = 'requested:0000000000';
		await records.writeChunk({ key, sourceToken: 'foreign', index: 0, payload: Uint8Array.of(17).buffer });
		await assert.rejects(records.chunk('requested', 0), /immutable source generation/u);
		await records.writeChunk({ key, sourceToken: 'requested', index: 1, payload: Uint8Array.of(17).buffer });
		await assert.rejects(records.chunk('requested', 0), /immutable source generation/u);
		assert.equal(await records.chunk('requested', 2), null);
	});
}

test('cancellation while waiting for the point-read backend prevents a PCM request', async context => {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `cancel-point-backend-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	context.after(() => database.close());
	const { promise: held, resolve: release } = createTestDeferred<void>();
	const records = new SourceRecordRepository({
		memory: getMemoryDatabase(name), database: async () => { await held; return database; },
	});
	const controller = new AbortController(), reason = new Error('Cancel before the backend is available');
	const read = records.chunk('base', 0, controller.signal);
	controller.abort(reason);
	release();
	await assert.rejects(read, error => error === reason);
	assert.equal(indexedDB.stats.getRequests.length, 0);
	assert.equal(indexedDB.stats.activeTransactions, 0);
});

test('owned COW sessions use fresh bounded owner lookup while preserving all generation fences', async (context) => {
	const { SourceReadRepository } = await import('../src/common/editor/storage/source-read-repository.ts');
	const memory = getMemoryDatabase(`owned-owner-${crypto.randomUUID()}`);
	const records = new SourceRecordRepository({ memory, database: async () => null });
	for (let index = 0; index < 100; index += 1) await records.putMetadata({
		id: `source-${index}`, sourceToken: `token-${index}`, storage: index === 99 ? 'indexeddb-chunks' : 'copy-on-write',
		baseSourceId: index === 99 ? null : `source-${index + 1}`, frameCount: 1, frameLength: 1,
		channelCount: 1, chunkFrames: 1, chunkCount: 1, sampleRate: 48_000, pcmEncodingVersion: 1,
	});
	await records.writeChunk({ key: 'token-99:0000000000', sourceToken: 'token-99', index: 0, frames: 1, channels: [Float32Array.of(0.25)] });
	let decodedSource = '';
	const reader = new SourceReadRepository({ records, opfs: {} as never, pcm: {
		async decodeRecord(record: Record<string, unknown>, source: Record<string, unknown>) {
			decodedSource = String(source.id);
			return { index: Number(record.index), frames: Number(record.frames), channels: (record.channels as Float32Array[]).map((channel) => channel.slice()) };
		},
	} as never });
	const fence = context.mock.method(records, 'getGenerationFences');
	const ownerLookup = context.mock.method(records, 'firstChunk');
	const session = await reader.openSession('source-0'); assert.ok(session);
	assert.equal((await session.chunk(0)).channels[0]?.[0], 0.25); assert.equal(decodedSource, 'source-99');
	await records.writeChunk({ key: 'token-20:0000000000', sourceToken: 'token-20', index: 0, frames: 1, channels: [Float32Array.of(-0.5)] });
	assert.equal((await session.chunk(0)).channels[0]?.[0], -0.5); assert.equal(decodedSource, 'source-20');
	assert.equal(fence.mock.callCount(), 5);
	const [firstFence] = fence.mock.calls;
	assert.ok(firstFence);
	assert.equal(firstFence.arguments[0].length, 100);
	for (const { arguments: [ids] } of fence.mock.calls) assert.equal(ids, firstFence.arguments[0]);
	assert.equal(ownerLookup.mock.callCount(), 2);
	const [firstOwner, secondOwner] = ownerLookup.mock.calls;
	assert.ok(firstOwner && secondOwner);
	assert.equal(firstOwner.arguments[0].length, 99);
	assert.equal(firstOwner.arguments[0], secondOwner.arguments[0]);
	const metadata = await records.getMetadata('source-99'); assert.ok(metadata);
	await records.putMetadata({ ...metadata, sourceToken: 'changed' });
	await assert.rejects(session.chunk(0), /generation changed/iu); await session.release();
});

test('IndexedDB point and owner reads hand off the request payload without copying it again', async (context) => {
	const name = `owner-payload-detach-${crypto.randomUUID()}`;
	const database = await openDatabase(createInstrumentedIndexedDB() as unknown as IDBFactory, name);
	context.after(() => database.close());
	const records = new SourceRecordRepository({ memory: getMemoryDatabase(name), database: async () => database });
	const expected = Uint8Array.of(7, 37, 73);
	await records.writeChunk({ key: 'overlay:0000000003', sourceToken: 'overlay', index: 3, payload: expected.buffer });

	const originalSlice = ArrayBuffer.prototype.slice;
	let slices = 0;
	context.mock.method(ArrayBuffer.prototype, 'slice', function (this: ArrayBuffer, start: number, end?: number) {
		if (this.byteLength === expected.length && new Uint8Array(this)[0] === expected[0]) slices++;
		return originalSlice.call(this, start, end);
	});
	const point = (await records.chunk('overlay', 3))?.payload;
	const selected = (await records.firstChunk(['newer', 'overlay'], 3))?.record.payload;
	assert.ok(point instanceof ArrayBuffer && selected instanceof ArrayBuffer);
	assert.equal(slices, 0);
	new Uint8Array(point).fill(0);
	assert.deepEqual(new Uint8Array(selected), expected);
	new Uint8Array(selected).fill(0);
	assert.deepEqual(new Uint8Array((await records.chunk('overlay', 3))?.payload as ArrayBuffer), expected);
	const legacyView = Uint8Array.of(0, 7, 37, 73, 0).subarray(1, 4);
	await records.writeChunk({ key: 'overlay:0000000004', sourceToken: 'overlay', index: 4, payload: legacyView });
	const legacyResult = (await records.chunk('overlay', 4))?.payload;
	assert.ok(legacyResult instanceof ArrayBuffer);
	assert.deepEqual(new Uint8Array(legacyResult), expected);
});
