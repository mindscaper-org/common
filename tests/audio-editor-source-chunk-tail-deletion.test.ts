/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { SourceRecordRepository } from '../src/common/editor/storage/source-record-repository.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { InstrumentedKeyRange } from './helpers/instrumented-indexeddb-keys.ts';

test('IndexedDB tail deletion reads no PCM payloads from the retained prefix or tail', async (context) => {
	const fixture = await storageFixture(context, 32, 65_536);

	await fixture.records.deleteChunksFrom('raw-pcm', 31);

	const { cursorRequests, keyCursorRequests, getRequests } = fixture.indexedDB.stats;
	assert.equal(cursorRequests.filter(({ store }) => store === 'sourceChunks').length, 0);
	assert.ok(keyCursorRequests.filter(({ store }) => store === 'sourceChunks').length > 2);
	assert.equal(getRequests.filter(({ store }) => store === 'sourceChunks').length, 0);
	assert.equal(fixture.indexedDB.recordCount(fixture.name, 'sourceChunks'), 32);
	assert.equal(await fixture.records.chunk('raw-pcm', 31), null);
	assert.equal(await pcmSample(fixture.records, 'raw-pcm', 30), 0.9375);
	assert.equal(await pcmSample(fixture.records, 'other', 31), 0.75);
});

test('IndexedDB tail deletion includes legacy chunks missing from the geometry index', async (context) => {
	const fixture = await storageFixture(context, 24, 1);
	const index = 11;
	const key = chunkKey('raw-pcm', index);
	fixture.indexedDB.seedRecord(fixture.name, 'sourceChunks', {
		key, sourceToken: 'raw-pcm', index: String(index), payload: Float32Array.of(0.5).buffer,
	});
	await fixture.records.deleteChunksFrom('raw-pcm', 7);
	for (let retained = 0; retained < 7; retained++) assert.equal(await pcmSample(fixture.records, 'raw-pcm', retained), retained / 32);
	assert.equal(await fixture.records.chunk('raw-pcm', index), null);
	assert.equal(fixture.indexedDB.recordCount(fixture.name, 'sourceChunks'), 8);
	assert.equal(await pcmSample(fixture.records, 'other', 31), 0.75);
});

test('IndexedDB tail deletion remains retryable after a failed delete request', async (context) => {
	const fixture = await storageFixture(context, 24, 1);
	const failure = new DOMException('Native delete failed.', 'UnknownError');
	fixture.indexedDB.failNextDeleteForStore('sourceChunks', failure);
	await assert.rejects(fixture.records.deleteChunksFrom('raw-pcm', 7), error => error === failure);
	assert.equal(fixture.indexedDB.recordCount(fixture.name, 'sourceChunks'), 25);
	assert.equal(fixture.indexedDB.stats.activeTransactions, 0);

	await fixture.records.deleteChunksFrom('raw-pcm', 7);
	assert.equal(fixture.indexedDB.recordCount(fixture.name, 'sourceChunks'), 8);
	assert.equal(await pcmSample(fixture.records, 'raw-pcm', 6), 0.1875);
	assert.equal(await pcmSample(fixture.records, 'other', 31), 0.75);
});

async function storageFixture(context: TestContext, count: number, frames: number) {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
	Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: InstrumentedKeyRange });
	context.after(() => {
		if (previous) Object.defineProperty(globalThis, 'IDBKeyRange', previous);
		else Reflect.deleteProperty(globalThis, 'IDBKeyRange');
	});
	const indexedDB = createInstrumentedIndexedDB();
	const name = `pcm-tail-deletion-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	context.after(() => database.close());
	const records = new SourceRecordRepository({ memory: getMemoryDatabase(name), database: async () => database });
	for (let index = 0; index < count; index++) {
		const payload = new Float32Array(frames);
		payload[0] = index / 32;
		await records.writeChunk({
			key: chunkKey('raw-pcm', index), sourceToken: 'raw-pcm', index, frames, payload: payload.buffer,
		});
	}
	await records.writeChunk({
		key: chunkKey('other', 31), sourceToken: 'other', index: 31, frames: 1, payload: Float32Array.of(0.75).buffer,
	});
	return { indexedDB, name, records };
}

async function pcmSample(records: SourceRecordRepository, token: string, index: number): Promise<number> {
	const record = await records.chunk(token, index);
	assert.ok(record?.payload instanceof ArrayBuffer);
	return new Float32Array(record.payload)[0]!;
}

function chunkKey(token: string, index: number): string {
	return `${token}:${String(index).padStart(10, '0')}`;
}
