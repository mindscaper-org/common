/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { digestMediaContent, type MediaContentDigestBlob } from '../src/common/media/content-digest.ts';
import { deleteByIndex, readCursorPage, request, transact } from '../src/common/media/indexeddb.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { compareInstrumentedKeys } from './helpers/instrumented-indexeddb-keys.ts';

test('content hashing refuses incomplete blob providers and preserves read failures', async () => {
	const failure = new Error('The retained media could not be read');
	for (const [blob, error] of [
		[{ size: 1 }, /provide Blob.slice/u],
		[{ size: 1, slice: () => ({}) }, /provide arrayBuffer/u],
		[{ size: 1, slice: () => ({ arrayBuffer: () => Promise.reject(failure) }) }, failure],
		[{ size: 1, slice: () => ({ arrayBuffer: () => Promise.resolve(new Uint8Array(1)) }) }, /return an ArrayBuffer/u],
	] as const) {
		await assert.rejects(digestMediaContent(blob as unknown as MediaContentDigestBlob), error);
	}
});

test('cursor pages reject a failed request instead of returning a partial page', async () => {
	const pending = {} as IDBRequest<IDBCursorWithValue | null>;
	const source = { openCursor: () => pending } as unknown as IDBObjectStore;
	const reading = readCursorPage(source);
	pending.onerror?.call(pending, new Event('error'));
	await assert.rejects(reading, /Could not enumerate IndexedDB/u);
});

test('a cursor continuation failure retains its cause and does not publish the page', async () => {
	const failure = new Error('The cursor transaction became inactive');
	const pending = { result: { primaryKey: 'a', key: 'index', continuePrimaryKey() { throw failure; } } } as unknown as IDBRequest<IDBCursorWithValue | null>;
	const source = { objectStore: {}, openCursor: () => pending } as unknown as IDBIndex;
	const reading = readCursorPage(source, { query: 'index', afterPrimaryKey: 'z' });
	pending.onsuccess?.call(pending, new Event('success'));
	await assert.rejects(reading, error => error === failure);
});

test('a range on a primary store seeks by its key without calling the index-only cursor method', async () => {
	const pending = {
		result: {
			primaryKey: 'session:001',
			continue(key: string) { assert.equal(key, 'session:064'); },
			continuePrimaryKey() { throw new DOMException('The cursor is not from an index.', 'InvalidAccessError'); },
		} as IDBCursorWithValue | null,
	} as IDBRequest<IDBCursorWithValue | null>;
	const store = { openCursor: () => pending } as unknown as IDBObjectStore;
	const reading = readCursorPage(store, {
		query: {} as IDBKeyRange,
		afterPrimaryKey: 'session:064',
	});
	const result = { ...pending.result, primaryKey: 'session:065', value: 'session:065', continue() {} };
	pending.onsuccess?.call(pending, new Event('success'));
	Object.defineProperty(pending, 'result', { value: result, configurable: true });
	pending.onsuccess?.call(pending, new Event('success'));
	Object.defineProperty(pending, 'result', { value: null });
	pending.onsuccess?.call(pending, new Event('success'));
	assert.deepEqual(await reading, ['session:065']);
});

for (const after of ['row', undefined]) {
	test(`cursor pages reject an advance failure after ${after === undefined ? 'projection' : 'the exact resume boundary'}`, async () => {
		const failure = new DOMException('The cursor transaction became inactive.', 'TransactionInactiveError');
		const pending = {
			result: { primaryKey: 'row', value: 'record', continue() { throw failure; } },
		} as unknown as IDBRequest<IDBCursorWithValue | null>;
		const source = { openCursor: () => pending } as unknown as IDBObjectStore;
		const reading = readCursorPage(source, { afterPrimaryKey: after });
		assert.doesNotThrow(() => pending.onsuccess?.call(pending, new Event('success')));
		await assert.rejects(reading, (error: unknown) => error === failure);
	});
}

for (const prefix of [undefined, 'group'] as const) {
	test(`cursor page boundaries follow IndexedDB ordering for ${prefix ? 'compound' : 'numeric'} keys`, async (context) => {
		const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
		Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { cmp: compareInstrumentedKeys } });
		context.after(() => {
			if (original) Object.defineProperty(globalThis, 'indexedDB', original);
			else Reflect.deleteProperty(globalThis, 'indexedDB');
		});
		const raw = createInstrumentedIndexedDB();
		const opening = (raw as unknown as IDBFactory).open(context.name, 1);
		opening.onupgradeneeded = () => { opening.result.createObjectStore('analysis', { keyPath: 'key' }); };
		const database = await request(opening);
		context.after(() => database.close());
		const keyFor = (number: number): IDBValidKey => prefix === undefined ? number : [prefix, number];
		for (const number of [2, 10, 11, 100]) {
			raw.seedRecord(context.name, 'analysis', { key: keyFor(number), value: number });
		}
		const page = await transact(database, 'analysis', 'readonly', ({ analysis }) => readCursorPage(analysis, {
			afterPrimaryKey: keyFor(2),
			maximumPrimaryKey: keyFor(11),
			project: (_value, key) => key,
		}));
		assert.deepEqual(page, [keyFor(10), keyFor(11)]);
	});
}

test('indexed deletion rejects a synchronous object-store refusal from the cursor event', async () => {
	const refusal = new DOMException('The store is read-only.', 'ReadOnlyError');
	const fixture = indexedDeletion(() => { throw refusal; });
	const completion = deleteByIndex(fixture.index, 'project');

	assert.doesNotThrow(fixture.deliver);
	await assert.rejects(completion, (error: unknown) => error === refusal);
	assert.equal(fixture.advances(), 0);
});

test('indexed deletion propagates the delete request failure before cursor termination', async () => {
	const failure = new DOMException('The delete request failed.', 'UnknownError');
	const deletion: Pick<IDBRequest<undefined>, 'onerror' | 'error'> = { onerror: null, error: failure };
	const fixture = indexedDeletion(() => deletion);
	const completion = deleteByIndex(fixture.index, 'project');

	fixture.deliver();
	assert.ok(deletion.onerror);
	deletion.onerror.call(deletion as IDBRequest<undefined>, new Event('error'));
	fixture.finish();
	await assert.rejects(completion, (error: unknown) => error === failure);
	assert.equal(fixture.advances(), 1);
});

function indexedDeletion(remove: () => Pick<IDBRequest<undefined>, 'onerror' | 'error'>) {
	let advances = 0;
	const cursor = { primaryKey: 'revision', continue() { advances++; } } as IDBCursor;
	const request: {
		result: IDBCursor | null;
		onsuccess: IDBRequest<IDBCursor | null>['onsuccess'];
	} = { result: cursor, onsuccess: null };
	const index = {
		openKeyCursor(key: string) {
			assert.equal(key, 'project');
			return request;
		},
		objectStore: {
			delete(key: string) {
				assert.equal(key, 'revision');
				return remove();
			},
		},
	} as unknown as IDBIndex;
	const deliver = () => request.onsuccess?.call(request as IDBRequest<IDBCursor | null>, new Event('success'));
	return {
		index,
		deliver,
		finish() { request.result = null; deliver(); },
		advances: () => advances,
	};
}
