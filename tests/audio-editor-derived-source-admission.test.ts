/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createProjectStore } from '../src/common/editor/storage.js';
import { SourceRecordRepository, type SourceChunkRecord } from '../src/common/editor/storage/source-record-repository.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

const BASE = 'base-audio';

function openStore(context: TestContext, indexedDB: IDBFactory | null = null) {
	const store = createProjectStore({
		indexedDB, preferOpfs: false, databaseName: `overlay-admission-${crypto.randomUUID()}`,
	});
	context.after(() => store.close());
	return store;
}

async function openFixture(context: TestContext, indexedDB: IDBFactory | null = null) {
	const store = openStore(context, indexedDB);
	const writer = await store.beginSourceWrite(BASE, { sampleRate: 48_000, channelCount: 1, chunkFrames: 2 });
	for (let index = 0; index < 3; index++) await writer.write([Float32Array.of(index / 4, -(index + 1) / 4)]);
	await writer.commit();
	return store;
}

const replacement = (index: number, values = [-0.5, 0.75]) => ({ index, channels: [Float32Array.from(values)] });

for (const { label, metadata, chunk, reason } of [
	{ label: 'a different sample rate', metadata: { sampleRate: 24_000 }, chunk: replacement(0), reason: /sample rate/u },
	{ label: 'an invalid sample rate', metadata: { sampleRate: 0 }, chunk: replacement(0), reason: /sample rate/u },
	{ label: 'a different chunk size', metadata: { chunkFrames: 3 }, chunk: replacement(0, [-0.5, 0, 0.5]), reason: /chunk size/u },
	{ label: 'a different channel count', metadata: { channelCount: 2 }, chunk: replacement(0), reason: /channel count/u },
	{ label: 'a fractional index', metadata: {}, chunk: replacement(1.5), reason: /chunk index/u },
]) {
	test(`copy-on-write admission refuses ${label} before staging bytes`, async (context) => {
		const store = await openFixture(context, createInstrumentedIndexedDB() as unknown as IDBFactory);
		const writes = context.mock.method(SourceRecordRepository.prototype, 'writeChunk');
		await assert.rejects(store.writeDerivedSource('edited', BASE, [chunk], metadata), reason);
		assert.equal(writes.mock.callCount(), 0);
		assert.equal(await store.getSourceMetadata('edited'), null);
	});
}

test('copy-on-write admission refuses regular geometry contradicted by the base chunk count', async (context) => {
	const store = await openFixture(context);
	const base = await store.getSourceMetadata(BASE);
	assert.ok(base);
	store.memory.sources.set(BASE, { ...base, chunkCount: 4 });
	await assert.rejects(store.writeDerivedSource('edited', BASE, [replacement(0)]), /chunk count/u);
	assert.deepEqual(await store.listSources(), [{ ...base, chunkCount: 4 }]);
});

test('uncloneable derived metadata cannot leave a replacement chunk in storage', async (context) => {
	const store = await openFixture(context);
	const keys = [...store.memory.sourceChunks.keys()];
	await assert.rejects(store.writeDerivedSource('edited', BASE, [replacement(0)], { invalid: () => 1 }), { name: 'DataCloneError' });
	assert.deepEqual([...store.memory.sourceChunks.keys()], keys);
	assert.equal(await store.getSourceMetadata('edited'), null);
});

test('the payload and published derived descriptor use the captured metadata through a streaming write', async (context) => {
	const store = await openFixture(context, createInstrumentedIndexedDB() as unknown as IDBFactory);
	const authored = { sampleRate: 48_000, chunkFrames: 2, analysis: { title: 'Initial take' } };
	async function* chunks() {
		yield replacement(0);
		authored.sampleRate = 24_000;
		authored.chunkFrames = 3;
		authored.analysis.title = 'Later draft';
		yield replacement(2, [0.25, -0.5]);
	}

	const result = await store.writeDerivedSourceChunks('edited', BASE, chunks(), authored);
	assert.equal(result.sampleRate, 48_000);
	assert.equal(result.chunkFrames, 2);
	assert.deepEqual(result.analysis, { title: 'Initial take' });
	const samples: number[] = [];
	for await (const chunk of store.readSourceChunks('edited')) samples.push(...chunk.channels[0]!);
	assert.deepEqual(samples, [-0.5, 0.75, 0.25, -0.5, 0.25, -0.5]);
});

test('cancellation during a staged replacement write closes the stream before requesting another chunk', async (context) => {
	const store = await openFixture(context);
	const keys = [...store.memory.sourceChunks.keys()];
	const abort = new AbortController();
	const reason = new Error('Cancel during storage write');
	const writeChunk = SourceRecordRepository.prototype.writeChunk;
	context.mock.method(SourceRecordRepository.prototype, 'writeChunk', async function (this: SourceRecordRepository, chunk: SourceChunkRecord) {
		await writeChunk.call(this, chunk);
		if (chunk.sourceToken.startsWith('edited:cow:')) abort.abort(reason);
	});
	let pulled = 0;
	let closed = false;
	async function* chunks() {
		try {
			pulled++;
			yield replacement(0);
			pulled++;
			yield replacement(1);
		} finally { closed = true; }
	}
	await assert.rejects(store.writeDerivedSourceChunks('edited', BASE, chunks(), {}, abort.signal), (error) => error === reason);
	assert.equal(pulled, 1);
	assert.equal(closed, true);
	assert.deepEqual([...store.memory.sourceChunks.keys()], keys);
});

test('the memory derived writer hands off the private replacement planes without another buffer slice', async (context) => {
	const store = await openFixture(context);
	const values = [-0.125, 0.375];
	const bufferSlice = ArrayBuffer.prototype.slice;
	let slices = 0;
	context.mock.method(ArrayBuffer.prototype, 'slice', function (this: ArrayBuffer, start: number, end?: number) {
		if (this.byteLength === 8 && new Float32Array(this)[0] === values[0]) slices++;
		return bufferSlice.call(this, start, end);
	});
	const chunk = replacement(0, values);
	await store.writeDerivedSource('edited', BASE, [chunk]);
	assert.equal(slices, 1, 'only the memory repository takes a final stored snapshot');
	chunk.channels[0]!.fill(0);
	assert.deepEqual([...(await store.readSourceChunk('edited', 0)).channels[0]!], values);
});

test('a resolved derived metadata publication wins over a late abort', async (context) => {
	const store = await openFixture(context);
	const abort = new AbortController();
	const publish = SourceRecordRepository.prototype.putDerivedMetadataIfBaseCurrent;
	context.mock.method(SourceRecordRepository.prototype, 'putDerivedMetadataIfBaseCurrent',
		async function (this: SourceRecordRepository, ...args: Parameters<typeof publish>) {
			const result = await publish.apply(this, args);
			abort.abort(new DOMException('Cancel after publication', 'AbortError'));
			return result;
		});
	async function* chunks() { yield replacement(0); }
	const result = await store.writeDerivedSourceChunks('edited', BASE, chunks(), {}, abort.signal);
	assert.equal((await store.getSourceMetadata('edited'))?.sourceToken, result.sourceToken);
	assert.deepEqual([...(await store.readSourceChunk('edited', 0)).channels[0]!], [-0.5, 0.75]);
});

test('a legacy single-chunk source without a nominal size still supports a complete sparse replacement', async (context) => {
	const store = openStore(context);
	const writer = await store.beginSourceWrite(BASE, { sampleRate: 48_000 });
	await writer.write([Float32Array.of(0.125, 0.25, 0.5)]);
	const base = await writer.commit();
	store.memory.sources.set(BASE, { ...base, chunkFrames: null });
	const edited = await store.writeDerivedSource('edited', BASE, [replacement(0, [-0.5, 0, 0.5])]);
	assert.equal(edited.chunkFrames, 3);
	assert.equal(edited.frameCount, 3);
	assert.deepEqual([...(await store.readSourceChunk('edited', 0)).channels[0]!], [-0.5, 0, 0.5]);
});

test('derived write admission reads the target and base in one metadata snapshot', async (context) => {
	const store = await openFixture(context, createInstrumentedIndexedDB() as unknown as IDBFactory);
	const batches = context.mock.method(SourceRecordRepository.prototype, 'getMetadataMany');
	const points = context.mock.method(SourceRecordRepository.prototype, 'getMetadata');
	await store.writeDerivedSource('edited', BASE, [replacement(0)]);
	assert.equal(points.mock.callCount(), 0);
	assert.deepEqual(batches.mock.calls.map(({ arguments: [ids] }) => ids), [[BASE, 'edited']]);
});
