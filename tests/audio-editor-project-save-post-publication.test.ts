/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ProjectSaveConflictError } from '../src/common/editor/controller/document/project-save-service.ts';
import { ProjectCommittedMaintenanceError } from '../src/common/editor/storage/project-committed-maintenance-error.ts';
import { deferred } from './helpers/async-test-control.ts';
import { projectSaveFixture } from './helpers/project-save-fixture.ts';

const PROJECT = { id: 'project', revision: 0 };

test('a failed last-project preference write preserves the saved document and runs maintenance', async () => {
	const failure = new Error('Last project preference write failed');
	const maintenance: string[] = [];
	const runtime = projectSaveFixture({
		persistActiveProjectId: async () => { throw failure; },
		garbageCollect: async () => { maintenance.push('collect'); },
		refreshStorageUsage: async () => { maintenance.push('refresh'); },
	});

	await runtime.service.flushProject();

	assert.deepEqual(runtime.writes, [PROJECT]);
	assert.deepEqual(runtime.publications, ['saved']);
	assert.deepEqual(runtime.errors, [failure]);
	assert.deepEqual(maintenance, ['collect', 'refresh']);
});

test('a durable save clears the close warning while its last-project preference write is pending', async () => {
	const preference = deferred<void>();
	const preferenceStarted = deferred<void>();
	let warn: ((event: BeforeUnloadEvent) => void) | undefined;
	let dirty = true;
	const runtime = projectSaveFixture({
		beforeUnloadTarget: { addEventListener: (_type, listener) => { warn = listener; } },
		hasUnsavedProjectChanges: () => dirty,
		markProjectSaved: () => { dirty = false; },
		persistActiveProjectId: async () => { preferenceStarted.resolve(); await preference.promise; },
	});

	const saving = runtime.service.flushProject();
	try {
		await preferenceStarted.promise;
		let prevented = false;
		warn?.({ preventDefault: () => { prevented = true; }, returnValue: '' } as unknown as BeforeUnloadEvent);
		assert.deepEqual(runtime.writes, [PROJECT]);
		assert.deepEqual(runtime.publications, ['saved']);
		assert.equal(prevented, false);
	} finally {
		preference.resolve();
		await saving;
	}
});

test('a throwing saved-status observer does not reverse durability or skip maintenance', async () => {
	const failure = new Error('Save status observer failed');
	const publications: string[] = [];
	let refreshed = false;
	const runtime = projectSaveFixture({
		publish(status) { publications.push(status); if (status === 'saved') throw failure; },
		refreshStorageUsage: async () => { refreshed = true; },
	});

	await runtime.service.flushProject();

	assert.deepEqual(runtime.writes, [PROJECT]);
	assert.deepEqual(publications, ['saved']);
	assert.deepEqual(runtime.errors, [failure]);
	assert.equal(refreshed, true);
});

test('a throwing saved-tab observer leaves the saved status and usage update reachable', async () => {
	const failure = new Error('Saved tab observer failed');
	let refreshed = false;
	const runtime = projectSaveFixture({
		markProjectSaved: () => { throw failure; },
		refreshStorageUsage: async () => { refreshed = true; },
	});

	await runtime.service.flushProject();

	assert.deepEqual(runtime.writes, [PROJECT]);
	assert.deepEqual(runtime.publications, ['saved']);
	assert.deepEqual(runtime.errors, [failure]);
	assert.equal(refreshed, true);
});

test('a newer edit from a saved-tab observer retains its saving status', async () => {
	let editAfterFirstSave = true;
	const runtime = projectSaveFixture({
		markProjectSaved: () => {
			if (!editAfterFirstSave) return;
			editAfterFirstSave = false;
			runtime.setProject({ ...PROJECT, revision: 1 });
			runtime.service.scheduleAutosave();
		},
	});

	await runtime.service.flushProject();

	assert.deepEqual(runtime.publications, ['saving']);
	runtime.fire();
	await runtime.service.drain();
	assert.deepEqual(runtime.publications, ['saving', 'saved']);
	assert.deepEqual(runtime.writes, [PROJECT, { ...PROJECT, revision: 1 }]);
});

test('a throwing dirty-status observer leaves the original write failure observable', async () => {
	const storage = new Error('Project write failed');
	const observer = new Error('Dirty status observer failed');
	const runtime = projectSaveFixture({
		saveProject: async () => { throw storage; },
		publish(status) { if (status === 'dirty') throw observer; },
	});

	await assert.rejects(runtime.service.flushProject()!, (error) => error === storage);
	assert.deepEqual(runtime.errors, [observer, storage]);
	assert.equal(runtime.service.pendingSnapshots.size, 0);
});

test('an error reporter cannot replace a failed write or prevent later maintenance', async () => {
	const write = new Error('Project write failed');
	const maintenance = new Error('Source collection failed');
	const report = new Error('Error observer failed');
	const errors: unknown[] = [];
	let failWrite = true;
	let refreshed = false;
	const runtime = projectSaveFixture({
		saveProject: async () => { if (failWrite) throw write; },
		garbageCollect: async () => { throw maintenance; },
		refreshStorageUsage: async () => { refreshed = true; },
		handleError(error) { errors.push(error); throw report; },
	});

	await assert.rejects(runtime.service.flushProject()!, (error) => error === write);
	failWrite = false;
	await runtime.service.flushProject();

	assert.deepEqual(errors, [write, maintenance]);
	assert.deepEqual(runtime.publications, ['dirty', 'saved']);
	assert.equal(refreshed, true);
});

test('a throwing conflict observer preserves the typed durability conflict after revoking write access', async () => {
	const failure = new Error('Conflict presentation failed');
	let readOnly = false;
	const runtime = projectSaveFixture({
		isReadOnly: () => readOnly,
		getWriteFence: () => 'fence',
		saveProjectIfCurrentWithWriteFence: async () => null,
		onPublicationConflict: () => { readOnly = true; throw failure; },
	});
	runtime.service.recordPersistedSnapshot(PROJECT);

	await assert.rejects(runtime.service.flushProject()!, ProjectSaveConflictError);
	assert.deepEqual(runtime.publications, ['dirty']);
	assert.equal(runtime.errors[0], failure);
	assert.ok(runtime.errors[1] instanceof ProjectSaveConflictError);
});

test('an eager repository maintenance failure still records the committed project', async () => {
	const committed = { ...PROJECT, revision: 1 };
	const failure = new ProjectCommittedMaintenanceError(committed, new Error('Revision pruning failed'));
	const runtime = projectSaveFixture({ saveProject: async () => { throw failure; } });
	runtime.setProject(committed);

	await runtime.service.flushProject();

	assert.deepEqual(runtime.service.getPersistedSnapshot(PROJECT.id), committed);
	assert.deepEqual(runtime.publications, ['saved']);
	assert.deepEqual(runtime.errors, [failure]);
});

test('a stored snapshot check cannot confirm an earlier baseline after it was replaced', async () => {
	const runtime = projectSaveFixture();
	const stored = deferred<unknown>();
	runtime.service.recordPersistedSnapshot(PROJECT);

	const check = runtime.service.isPersistedSnapshotCurrent(PROJECT.id, () => stored.promise);
	const revised = { ...PROJECT, revision: 1 };
	runtime.service.recordPersistedSnapshot(revised);
	stored.resolve(PROJECT);

	assert.equal(await check, false);
	assert.equal(await runtime.service.isPersistedSnapshotCurrent(PROJECT.id, async () => revised), true);
});

test('a failed manual snapshot clone preserves an already scheduled autosave of the same edit', async () => {
	const failure = new Error('Manual snapshot clone failed');
	let failClone = true;
	const edited = { ...PROJECT, revision: 1 };
	const runtime = projectSaveFixture({
		cloneProject: (project) => {
			if (failClone) throw failure;
			return { ...project };
		},
	});
	runtime.setProject(edited);
	runtime.service.scheduleAutosave();

	assert.throws(() => runtime.service.flushProject(), (error) => error === failure);
	failClone = false;
	runtime.fire();
	await runtime.service.drain();

	assert.deepEqual(runtime.writes, [edited]);
	assert.deepEqual(runtime.publications, ['saving', 'saved']);
});
