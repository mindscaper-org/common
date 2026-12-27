/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { SourceRecordRepository } from '../src/common/editor/storage/source-record-repository.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

for (const backend of ['memory', 'indexeddb'] as const) {
	test(`${backend} metadata batches preserve order, missing identities, and caller isolation`, async (context) => {
		const name = `metadata-batch-${backend}-${crypto.randomUUID()}`;
		const database = backend === 'indexeddb'
			? await openDatabase(createInstrumentedIndexedDB() as unknown as IDBFactory, name)
			: null;
		context.after(() => { database?.close(); });
		const records = new SourceRecordRepository({ memory: getMemoryDatabase(name), database: async () => database });
		await records.putMetadata({ id: 'first', sourceToken: 'first-token' });
		await records.putMetadata({ id: 'second', sourceToken: 'second-token' });
		const transaction = database ? context.mock.method(database, 'transaction') : null;

		const batch = await records.getMetadataMany(['second', 'missing', 'first', 'second']);
		assert.deepEqual(batch.map((record) => record?.sourceToken ?? null), ['second-token', null, 'first-token', 'second-token']);
		assert.notEqual(batch[0], batch[3]);
		if (transaction) assert.equal(transaction.mock.callCount(), 1);
		Reflect.set(batch[0] as object, 'sourceToken', 'changed-by-caller');
		assert.equal((await records.getMetadata('second'))?.sourceToken, 'second-token');
	});
}

test('IndexedDB source metadata point, batch, and catalog reads reuse detached request results', async (context) => {
	const name = `metadata-detach-${crypto.randomUUID()}`;
	const database = await openDatabase(createInstrumentedIndexedDB() as unknown as IDBFactory, name);
	context.after(() => database.close());
	const records = new SourceRecordRepository({ memory: getMemoryDatabase(name), database: async () => database });
	const id = 'detached-source';
	const original = { id, sourceToken: 'generation', opaque: { frames: [4, 8, 12] } };
	await records.putMetadata(original);

	const clone = globalThis.structuredClone;
	let copies = 0;
	context.mock.method(globalThis, 'structuredClone', (value: unknown) => {
		if (value && typeof value === 'object' && 'id' in value && value.id === id) copies++;
		return clone(value);
	});

	const opened = await records.getMetadata(id);
	const batch = await records.getMetadataMany([id, id, 'missing']);
	const catalog = await records.list();
	assert.deepEqual(opened, original);
	assert.deepEqual(batch, [original, original, null]);
	assert.deepEqual(catalog, [original]);
	assert.equal(copies, 4, 'one native snapshot per delivered record');
	(opened?.opaque as typeof original.opaque).frames[0] = -1;
	(batch[0]?.opaque as typeof original.opaque).frames[1] = -1;
	(catalog[0]?.opaque as typeof original.opaque).frames[2] = -1;
	assert.deepEqual(batch[1], original);
	assert.deepEqual(await records.getMetadata(id), original);
});
