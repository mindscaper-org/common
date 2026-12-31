/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { DERIVATIVE_CACHE_ENTRY_STORE_NAME, VIDEO_DERIVATIVE_STORE_NAME } from '../src/common/editor/storage/derivative-cache-entry.ts';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { hasStoredBinaryPathReference } from '../src/common/editor/storage/media-binary-reference-query.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME } from '../src/common/editor/storage/media-asset-staging-schema.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

void test('OPFS reachability checks indexed keys without fetching retained records', async t => {
	const indexedDB = createInstrumentedIndexedDB();
	const name = `binary-reference-${crypto.randomUUID()}`;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, name);
	t.after(() => database.close());
	const port = { memory: getMemoryDatabase(name), database: async () => database };
	const rows = [
		['sources', { id: 'pcm' }],
		['mediaAssets', { sourceId: 'original' }],
		[VIDEO_DERIVATIVE_STORE_NAME, { key: 'preview' }],
		[DERIVATIVE_CACHE_ENTRY_STORE_NAME, { key: 'cache' }],
		[MEDIA_ASSET_STAGING_STORE_NAME, { key: 'staged' }],
	] as const;
	for (const [store, row] of rows) {
		indexedDB.seedRecord(name, store, { ...row, path: `${store}.blob`, payload: new Uint8Array(64_000) });
	}
	for (const [store] of rows) assert.equal(await hasStoredBinaryPathReference(port, `${store}.blob`), true);
	assert.equal(await hasStoredBinaryPathReference(port, 'unreferenced.blob'), false);
	t.diagnostic(`value cursors ${indexedDB.stats.cursorRequests.length}, key cursors ${indexedDB.stats.keyCursorRequests.length}`);
	assert.equal(indexedDB.stats.cursorRequests.length, 0);
	assert.equal(indexedDB.stats.keyCursorRequests.length, 20, 'Each index admits at most the first matching key.');
});

void test('memory OPFS reachability stops at the matching record without copying the map', async t => {
	const memory = getMemoryDatabase(`binary-reference-${crypto.randomUUID()}`);
	memory.sources.set('owner', { path: 'retained.blob' });
	for (let index = 0; index < 199; index++) memory.sources.set(`other-${index}`, { path: 'different.blob' });
	memory.mediaAssetStaging.set('stream', { path: 'staged.blob' });
	const entries = memory.sources.entries.bind(memory.sources);
	let visits = 0;
	function* countEntries() {
		for (const entry of entries()) { visits++; yield entry; }
	}
	t.mock.method(memory.sources, Symbol.iterator, countEntries);
	t.mock.method(memory.sources, 'entries', countEntries);
	t.mock.method(memory.sources, 'values', function* () {
		for (const [, value] of countEntries()) yield value;
	});
	const port = { memory, database: async () => null };
	assert.equal(await hasStoredBinaryPathReference(port, 'retained.blob'), true);
	t.diagnostic(`memory records visited before finding the first owner ${visits}`);
	assert.equal(visits, 1);
	assert.equal(await hasStoredBinaryPathReference(port, 'staged.blob'), true);
	assert.equal(await hasStoredBinaryPathReference(port, 'unreferenced.blob'), false);
});
