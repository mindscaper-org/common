/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { LINKED_ORIGINAL_PROVISIONAL_ROOT_STORE_NAME } from '../src/common/editor/storage/linked-original-provisional-root.ts';
import { LINKED_ORIGINAL_STORE_NAME, linkedOriginalBindingKey } from '../src/common/editor/storage/linked-original-schema.ts';
import { audioInput, repositoryFixture } from './helpers/linked-original-repository-fixture.ts';

test('durable relink pairs a large root inventory during the existing alias scan', async (context) => {
	const fixture = await repositoryFixture(context, 'relink-root-inventory', 'indexeddb');
	const { databaseName, indexedDB, repository } = fixture;
	assert.ok(indexedDB);
	const input = audioInput();
	const target = await repository.putIfCurrent(input, null);
	assert.ok(target);
	for (let index = 0; index < 15; index++) {
		assert.ok(await repository.putIfCurrent(audioInput({
			projectId: `copy-${index}`,
			...(index < 3 ? {} : { storageKey: `storage-${index}` }),
		}), null));
	}
	indexedDB.stats.getRequests.length = 0;
	indexedDB.stats.cursorRequests.length = 0;

	const updated = await repository.putIfCurrent(audioInput({ locatorRevision: 'snapshot_audio_0000000002' }), target.bindingToken);
	assert.ok(updated);

	const reads = indexedDB.stats.getRequests.filter(({ store }) => store === LINKED_ORIGINAL_STORE_NAME);
	assert.deepEqual(reads.map(({ key }) => key), [linkedOriginalBindingKey(input.projectId, input.sourceId)]);
	assert.equal(indexedDB.stats.cursorRequests.filter(({ store }) => store === LINKED_ORIGINAL_STORE_NAME).length, 1);
	const roots = indexedDB.records(databaseName, LINKED_ORIGINAL_PROVISIONAL_ROOT_STORE_NAME);
	const records = indexedDB.records(databaseName, LINKED_ORIGINAL_STORE_NAME);
	assert.equal(roots.length, 16);
	assert.deepEqual(roots.map(({ bindingToken }) => bindingToken), records.map(({ binding }) => binding.bindingToken));
	assert.equal(records.filter(({ binding }) => binding.locatorRevision === updated.locatorRevision).length, 4);
});

test('memory relink reuses scanned rows to validate unrelated provisional roots', async (context) => {
	const { memory, repository } = await repositoryFixture(context, 'relink-memory-inventory', 'memory');
	const target = await repository.putIfCurrent(audioInput(), null);
	assert.ok(target);
	for (let index = 0; index < 8; index++) {
		assert.ok(await repository.putIfCurrent(audioInput({
			projectId: `other-${index}`,
			storageKey: `other-${index}`,
		}), null));
	}
	const records = memory.linkedVideoOriginalBindings;
	const get = context.mock.method(records, 'get');

	const updated = await repository.putIfCurrent(audioInput({ locatorRevision: 'snapshot_audio_0000000002' }), target.bindingToken);
	assert.ok(updated);

	const calls = get.mock.calls;
	assert.deepEqual(calls.map(({ arguments: [key] }) => key), [
		linkedOriginalBindingKey(target.projectId, target.sourceId),
		linkedOriginalBindingKey(target.projectId, target.sourceId),
	]);
});

test('durable audio relink checks managed PCM ownership without reading the source value', async (context) => {
	const { databaseName, indexedDB, repository } = await repositoryFixture(context, 'relink-source-keys', 'indexeddb');
	assert.ok(indexedDB);
	const input = audioInput();
	const target = await repository.putIfCurrent(input, null);
	assert.ok(target);
	indexedDB.seedRecord(databaseName, 'sources', {
		id: input.storageKey,
		blob: new Blob([new Uint8Array(1024 * 1024)]),
	}, input.storageKey);
	indexedDB.stats.getRequests.length = 0;

	const updated = await repository.putIfCurrent(audioInput({ locatorRevision: 'snapshot_audio_0000000002' }), target.bindingToken);
	assert.ok(updated);
	await assert.rejects(repository.putIfCurrent(audioInput({ sha256: 'bc'.repeat(32) }), updated.bindingToken), /retained as managed audio/u);
	assert.deepEqual(await repository.get(input.projectId, input.sourceId), updated);
	assert.equal(indexedDB.stats.getRequests.filter(({ store }) => store === 'sources').length, 0);
});

for (const backend of ['memory', 'indexeddb'] as const) {
	test(`relink checks unrelated root generations before publishing in ${backend}`, async (context) => {
		const { databaseName, indexedDB, memory, repository } = await repositoryFixture(context, 'relink-root-generation', backend);
		const input = audioInput();
		const target = await repository.putIfCurrent(input, null);
		const other = await repository.putIfCurrent(audioInput({ projectId: 'other', storageKey: 'other' }), null);
		assert.ok(target && other);
		const key = linkedOriginalBindingKey(other.projectId, other.sourceId);
		const record = {
			key,
			projectId: other.projectId,
			binding: { ...other, bindingToken: 'replacement_binding_token_1' },
		};
		if (indexedDB) indexedDB.seedRecord(databaseName, LINKED_ORIGINAL_STORE_NAME, record, key);
		else memory.linkedVideoOriginalBindings.set(key, record);

		for (const expected of [target.bindingToken, 'stale_binding_token_1', null]) {
			await assert.rejects(repository.putIfCurrent(input, expected), /does not match its extant binding generation/u);
		}
		assert.deepEqual(await repository.get(input.projectId, input.sourceId), target);
	});
}
