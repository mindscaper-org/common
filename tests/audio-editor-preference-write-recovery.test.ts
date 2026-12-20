/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { createAudioEditorPreferencesV1 } from '../src/common/editor/preferences.js';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { createSoundscaperProjectStore } from '../src/soundscaper/editor-project-store.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const currentKey = 'soundscaper:audio-editor-preferences-v1';
const compatibilityKey = 'audio-editor-preferences-v1';
type Preferences = ReturnType<typeof createAudioEditorPreferencesV1>;

for (const transient of [true, false]) test(`workspace preferences ${transient ? 'recover an aborted settings write' : 'retain the previous saved settings on a storage refusal'}`, async context => {
	const indexedDB = createInstrumentedIndexedDB();
	const store = createSoundscaperProjectStore({ indexedDB, preferOpfs: false });
	const { controller } = await controllerSession(context, { store });
	await controller.actions.preferences.setPanelVisibility('mixer', false);
	const previous = controller.getSnapshot().preferences as Preferences;
	assert.equal(previous.workspace.panels.mixer?.visible, false);
	const failure = new DOMException('The settings write failed.', transient ? 'AbortError' : 'QuotaExceededError');
	indexedDB.failNextPutForStore('settings', failure);
	const updating = controller.actions.preferences.setPanelVisibility('mixer', true);
	if (transient) {
		await updating;
		const current = controller.getSnapshot().preferences as Preferences;
		assert.equal(current.workspace.panels.mixer?.visible, true);
		assert.notEqual(controller.getSnapshot().status.state, 'error');
	} else {
		await assert.rejects(updating, { name: failure.name });
		assert.deepEqual(controller.getSnapshot().preferences, previous);
	}
	const exact = await store.loadSetting(currentKey);
	assert.deepEqual(exact, controller.getSnapshot().preferences);
	assert.deepEqual(await store.loadSetting(compatibilityKey), exact);
});

test('a concurrent stored preference wins over retrying the aborted earlier change', async context => {
	const indexedDB = createInstrumentedIndexedDB();
	const store = createSoundscaperProjectStore({ indexedDB, preferOpfs: false });
	const { controller } = await controllerSession(context, { store });
	await controller.actions.preferences.setPanelVisibility('mixer', false);
	const previous = controller.getSnapshot().preferences as Preferences;
	const replacement = { ...previous, workspace: { ...previous.workspace, activeId: 'concurrent-workspace' } };
	const { databaseName } = store;
	const database = await openDatabase(indexedDB as unknown as IDBFactory, databaseName);
	const transaction = database.transaction.bind(database);
	let writes = 0;
	context.mock.method(database, 'transaction', (...args: Parameters<IDBDatabase['transaction']>) => {
		const storeNames = typeof args[0] === 'string' ? [args[0]] : args[0];
		if (args[1] === 'readwrite' && [...storeNames].includes('settings') && ++writes === 2) {
			for (const key of [currentKey, compatibilityKey]) {
				indexedDB.seedRecord(databaseName, 'settings', { key, value: replacement, generation: 'another-generation' });
			}
		}
		return transaction(...args);
	});
	indexedDB.failNextPutForStore('settings', new DOMException('The earlier write was aborted.', 'AbortError'));
	await assert.rejects(controller.actions.preferences.setPanelVisibility('mixer', true), { name: 'AbortError' });
	assert.equal(writes, 2);
	assert.deepEqual(controller.getSnapshot().preferences, previous);
	assert.deepEqual(await store.loadSetting(currentKey), replacement);
	assert.deepEqual(await store.loadSetting(compatibilityKey), replacement);
});
