/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectFileSaving } from '../src/common/editor/controller/document/internal/project-file-saving.ts';
import { deferred } from './helpers/async-test-control.ts';

for (const lostWriteAuthority of [false, true]) test(`automatic project file saving uses the prepared document, read-only=${String(lostWriteAuthority)}`, async () => {
	let project = { id: 'project', title: 'Mix', revision: 1, tracks: [{ id: 'voice', gain: 1 }] };
	let readOnly = false, scheduled: (() => void) | undefined;
	const saved: typeof project[] = [], target = { createWritable() {} };
	const saving = createProjectFileSaving({
		desktop: true, getProject: () => project,
		getOpenProjectIds: () => [project.id],
		getProjects: () => [{ project, readOnly }], getPreferences: () => ({ autoSaving: true, askBeforeClosing: true }),
		getWritableProject: id => id === project.id && !readOnly ? project : null,
		isProjectWritable: id => id === project.id && !readOnly,
		activate() {}, discard() {}, ask: async () => 'cancel',
		flushInternal: async () => {
			// Quiescing an external plug-in publishes its latest state as a new document generation.
			project = { ...project, revision: 3, tracks: [{ id: 'voice', gain: .25 }] };
			readOnly = lostWriteAuthority;
		},
		write: async value => { saved.push(value); return { fileHandle: target }; },
		prepareOriginal: async () => undefined, handleError: cause => { throw cause; },
		schedule: callback => { scheduled = callback; return 1; }, clear() {},
	});
	try {
		await saving.opened(project, { fileHandle: target });
		project = { ...project, revision: 2, title: 'Edited mix' };
		saving.observe(); assert.ok(scheduled); scheduled(); await saving.drain();
		if (lostWriteAuthority) assert.deepEqual(saved, [], 'an old writable snapshot cannot overwrite the file after a read-only transition');
		else {
			assert.equal(saved.length, 1);
			assert.equal(saved[0]!.tracks[0]!.gain, .25, 'the file must include the state prepared by its own save');
			assert.equal(await saving.hasChanges(project), false);
		}
	} finally { await saving.dispose(); }
});

test('a project file grant returned after loss of write access is released before any Scape writer opens', async () => {
	const project = { id: 'frames', title: 'Rough cut', revision: 1 };
	const originalFile = { id: 'saved-original', name: 'Rough cut.fscape' };
	const target = Object.freeze({ id: 'one-shot-target', name: originalFile.name });
	const pickerOpened = deferred<void>(), picked = deferred<typeof target>();
	const released: unknown[] = [];
	let writable = true, writes = 0;
	const saving = createProjectFileSaving({
		desktop: true, getProject: () => project, getOpenProjectIds: () => [project.id],
		getProjects: () => [{ project, readOnly: !writable }],
		getWritableProject: () => writable ? project : null, isProjectWritable: () => writable,
		getPreferences: () => ({ autoSaving: false, askBeforeClosing: true }),
		activate() {}, discard() {}, ask: async () => 'cancel', flushInternal() {},
		async write() { writes++; return {}; },
		async prepareOriginal() { pickerOpened.resolve(); return picked.promise; },
		async releaseSaveTarget(value: unknown) { released.push(value); },
		handleError: error => assert.fail(String(error)),
	});
	await saving.opened(project, { originalFile });
	const save = saving.save();
	const outcome = save.then(() => null, (error: unknown) => error);
	try {
		await Promise.race([pickerOpened.promise, outcome.then(() => assert.fail('The save target chooser did not open.'))]);
		writable = false;
	} finally { picked.resolve(target); await outcome; await saving.dispose(); }

	const error = await outcome;
	assert.ok(error instanceof Error);
	assert.equal(error.name, 'AbortError');
	assert.equal(writes, 0);
	assert.deepEqual(released, [target]);
	assert.strictEqual(released[0], target);
});
