/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createProjectStore } from '../src/common/editor/storage.js';
import { SourceRecordRepository } from '../src/common/editor/storage/source-record-repository.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

function openStore(context: TestContext, indexedDB: IDBFactory | null = null) {
	const store = createProjectStore({
		indexedDB, preferOpfs: false, databaseName: `source-layout-${crypto.randomUUID()}`,
	});
	context.after(() => store.close());
	return store;
}

for (const backend of ['memory', 'indexeddb'] as const) {
	function fixture(context: TestContext) {
		return openStore(context, backend === 'indexeddb'
			? createInstrumentedIndexedDB() as unknown as IDBFactory : null);
	}

	test(`${backend} PCM writes own samples before yielding to the staging checkpoint`, async (context) => {
		const store = fixture(context);
		const writer = await store.beginSourceWrite('source', { sampleRate: 48_000 });
		const input = Float32Array.of(-0, -0.5);
		const writing = writer.write([input]);
		input.fill(0.75);
		await writing;
		await writer.commit();
		assert.deepEqual([...(await store.readSourceChunk('source', 0)).channels[0]!], [-0, -0.5]);
	});

	test(`${backend} PCM refuses a fixed grid contradicted by the stored chunks`, async (context) => {
		const store = fixture(context);
		const writer = await store.beginSourceWrite('source');
		for (const values of [[0.25, 0.5], [0.75], [-0.5]]) await writer.write([Float32Array.from(values)]);
		// Four frames in three chunks implies this nominal grid would have only two chunks.
		await assert.rejects(writer.commit({ chunkFrames: 2 }), /chunk size/u);
		assert.equal(await store.getSourceMetadata('source'), null);
		const variable = await writer.commit();
		assert.equal(variable.chunkFrames, null);
		assert.equal(variable.chunkCount, 3);
		const frames: number[] = [];
		for await (const chunk of store.readSourceChunks('source')) frames.push(chunk.frames);
		assert.deepEqual(frames, [2, 1, 1]);
	});

	test(`${backend} PCM retries its first packet with the actual stored geometry after a write failure`, async (context) => {
		const store = fixture(context);
		const writer = await store.beginSourceWrite('source');
		const reason = new Error('First packet failed to reach storage');
		const write = context.mock.method(SourceRecordRepository.prototype, 'writeChunk', async () => { throw reason; });
		await assert.rejects(writer.write([Float32Array.of(0.25), Float32Array.of(0.5)]), (error) => error === reason);
		write.mock.restore();
		await writer.write([Float32Array.of(-0.5, 0.25)]);
		const source = await writer.commit();
		assert.equal(source.channelCount, 1);
		assert.equal(source.chunkFrames, 2);
		assert.deepEqual([...(await store.readSourceChunk('source', 0)).channels[0]!], [-0.5, 0.25]);
	});
}

test('memory PCM refuses empty planes before writing a zero-frame storage record', async (context) => {
	const store = openStore(context);
	const writer = await store.beginSourceWrite('source');
	await assert.rejects(writer.write([new Float32Array(0)]), /frames/u);
	await writer.write([Float32Array.of(0.25)]);
	assert.equal((await writer.commit()).chunkCount, 1);
});

test('memory PCM does not pack a temporary checksum payload for a legacy chunk', async (context) => {
	const store = openStore(context);
	const writer = await store.beginSourceWrite('source');
	const input = [Float32Array.of(-0, -0.5, 0.25), Float32Array.of(0.75, -0.25, 0.125)];
	const BufferConstructor = globalThis.ArrayBuffer;
	let packs = 0;
	context.mock.property(globalThis, 'ArrayBuffer', new Proxy(BufferConstructor, {
		construct(target, args: [number], newTarget) {
			if (args[0] === 24) packs++;
			return Reflect.construct(target, args, newTarget) as ArrayBuffer;
		},
	}));
	await writer.write(input);
	assert.equal(packs, 0);
	await writer.commit();
	const chunk = await store.readSourceChunk('source', 0);
	assert.deepEqual(chunk.channels, input);
});

test('source commit refuses uncloneable additions before sealing the writer so abort can remove its payload', async (context) => {
	const store = openStore(context);
	const writer = await store.beginSourceWrite('source');
	await writer.write([Float32Array.of(0.25)]);
	await assert.rejects(writer.commit({ invalid: () => 1 }), { name: 'DataCloneError' });
	await writer.abort();
	assert.equal(store.memory.sourceChunks.size, 0);
	assert.equal(await store.getSourceMetadata('source'), null);
});

test('normal source writes capture nested begin and commit metadata before their asynchronous work', async (context) => {
	const store = openStore(context);
	const begin = { details: { name: 'first take' } };
	const writer = await store.beginSourceWrite('source', begin);
	begin.details.name = 'later take';
	await writer.write([Float32Array.of(0.25)]);
	const extra = { annotation: { note: 'published note' } };
	const committing = writer.commit(extra);
	extra.annotation.note = 'later draft';
	const published = await committing;
	assert.deepEqual(published.details, { name: 'first take' });
	assert.deepEqual(published.annotation, { note: 'published note' });
});
