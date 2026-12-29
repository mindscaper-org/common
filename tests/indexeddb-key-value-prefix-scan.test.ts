/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { KeyValueRepository } from '../src/common/editor/storage/key-value-repository.ts';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { InstrumentedKeyRange } from './helpers/instrumented-indexeddb-keys.ts';
import { captureTestProperty } from './helpers/test-property-override.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

test('prefix inventory seeks across IndexedDB pages and delivers only keys in the exact prefix', async (context) => {
	const restoreIDBKeyRange = captureTestProperty(globalThis, 'IDBKeyRange');
	Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: InstrumentedKeyRange });
	context.after(restoreIDBKeyRange);
	const raw = createInstrumentedIndexedDB();
	const databaseName = context.name;
	const database = await openDatabase(raw as unknown as IDBFactory, databaseName);
	context.after(() => database.close());
	const prefix = 'capture:\uffff';
	const matches = [prefix, ...createFixtureArray(64, (number) => `${prefix}${String(number).padStart(2, '0')}`), `${prefix}\uffff-after`];
	const unrelated = ['before', 'capture:', 'capture;', 'later'];
	for (const key of [...unrelated, ...matches]) {
		raw.seedRecord(databaseName, 'analysis', { key, value: key });
	}
	const values = new KeyValueRepository({ memory: getMemoryDatabase(databaseName), database: async () => database }, 'analysis');
	assert.deepEqual((await values.listByPrefix(prefix)).map(({ key }) => key), matches);
	const cursors: readonly Readonly<{ query: unknown; delivered: number }>[] = raw.stats.cursorRequests;
	assert.equal(cursors.reduce((sum, cursor) => sum + cursor.delivered, 0), matches.length);
	assert.ok(cursors.every(({ query }) => query instanceof InstrumentedKeyRange));

	raw.stats.cursorRequests.length = 0;
	assert.equal(await values.deleteByPrefix(prefix), matches.length);
	assert.equal(cursors.reduce((sum, cursor) => sum + cursor.delivered, 0), matches.length);
	assert.deepEqual(raw.records(databaseName, 'analysis').map((record: { key: string }) => record.key), unrelated);
});


test('prefix deletion clears its namespace even above the unrelated analysis inventory limit', async (context) => {
	const memory = getMemoryDatabase(context.name);
	const values = new KeyValueRepository({ memory, database: async () => null }, 'analysis');
	for (let index = 0; index < 65_537; index += 1) {
		const key = `unrelated-analysis-${index}`;
		memory.analysis.set(key, { key, value: index });
	}
	await values.put('capture-cache:one', 1);
	await values.put('capture-cache:two', 2);
	assert.equal(await values.deleteByPrefix('capture-cache:'), 2);
	assert.equal(memory.analysis.size, 65_537);
	assert.equal(await values.get('unrelated-analysis-0'), 0);
	assert.equal(await values.get('capture-cache:one'), undefined);
});
