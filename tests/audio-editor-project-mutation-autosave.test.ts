/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { mutationFixture, projectFixture } from './helpers/project-mutation-fixture.ts';

const rename = { type: 'project/rename', title: 'Edited project' } as const;

test('a committed edit schedules autosave when the project observer throws', () => {
	const failure = new Error('Project observer failed');
	const edited = projectFixture(2);
	const events: string[] = [];
	const { service, state } = mutationFixture({
		executeHistory: (history) => ({ ...history, present: edited }),
		publish: () => { events.push('publish'); throw failure; },
		autosave: () => { events.push('autosave'); return true; },
	});

	assert.throws(() => service.commit(rename), (error) => error === failure);
	assert.equal(state.history.present, edited);
	assert.deepEqual(events, ['publish', 'autosave']);
});

test('project mutation preserves both failures if project and autosave observers throw', () => {
	const publication = new Error('Project observer failed');
	const autosave = new Error('Save status observer failed');
	const { service } = mutationFixture({
		publish: () => { throw publication; },
		autosave: () => { throw autosave; },
	});

	assert.throws(() => service.projectChanged(), (error) => {
		assert.ok(error instanceof AggregateError);
		assert.deepEqual(error.errors, [publication, autosave]);
		assert.equal(error.cause, autosave);
		return true;
	});
});

test('a reentrant edit owns its autosave after the outer observer returns', () => {
	const older = projectFixture(2);
	const newer = projectFixture(3);
	let current = projectFixture(1);
	const saved: number[] = [];
	const { service } = mutationFixture({
		getProject: () => current,
		setProject: (project) => { if (project) current = project; },
		executeHistory: (history) => ({ ...history, present: current === older ? newer : older }),
		publish: () => { if (current === older) service.commit(rename); },
		autosave: () => { saved.push(current.revision); return true; },
	});

	service.commit(rename);

	assert.equal(current, newer);
	assert.deepEqual(saved, [3]);
});

test('a project switch inside publication does not schedule an autosave for the activated project', () => {
	let current = projectFixture(1);
	const switched = { ...projectFixture(2), id: 'another-project' };
	const failure = new Error('Project observer failed');
	let autosaves = 0;
	const { service } = mutationFixture({
		getProject: () => current,
		publish: () => { current = switched; throw failure; },
		autosave: () => { autosaves++; return true; },
	});

	assert.throws(() => service.projectChanged(), (error) => error === failure);
	assert.equal(current, switched);
	assert.equal(autosaves, 0);
});

test('a synchronous visual source failure is reported while project publication and autosave continue', () => {
	const failure = new Error('Visual sources could not synchronize');
	const events: string[] = [];
	const { service } = mutationFixture({
		synchronizeVideoSources: ({ restoreHistory }) => {
			assert.equal(restoreHistory, true);
			throw failure;
		},
		handleError: (error) => { assert.equal(error, failure); events.push('error'); },
		publish: () => { events.push('publish'); },
		autosave: () => { events.push('autosave'); return true; },
	});

	service.projectChanged({ restoreHistory: true });

	assert.deepEqual(events, ['error', 'publish', 'autosave']);
});

test('an aborted visual source update does not report an error or interrupt autosave', () => {
	const events: string[] = [];
	const { service } = mutationFixture({
		synchronizeVideoSources: () => { throw new DOMException('The project changed', 'AbortError'); },
		handleError: () => { events.push('error'); },
		publish: () => { events.push('publish'); },
		autosave: () => { events.push('autosave'); return true; },
	});

	service.projectChanged();

	assert.deepEqual(events, ['publish', 'autosave']);
});

test('a failing observer inside a macro defers autosave until settlement', () => {
	const failure = new Error('Project observer failed');
	let failPublication = true;
	let saved = 0;
	const { service } = mutationFixture({
		publish: () => { if (failPublication) throw failure; },
		autosave: () => { saved += 1; return true; },
	});
	const transaction = service.beginMacroTransaction();

	assert.throws(() => service.commit(rename), (error) => error === failure);
	assert.equal(saved, 0);

	failPublication = false;
	transaction.rollback();
	assert.equal(saved, 1);
});
