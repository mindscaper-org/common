/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { handoffLinkedVideoRelinkChoice, type RetainedLinkedVideoRelinkChoice } from '../src/common/editor/ui/workspace/linked-video-choice-handoff.ts';
import {
	FIRST_LOCATOR,
	changedVideoFile,
	createHarness,
	videoFile,
} from './helpers/project-bin-video-relink-harness.ts';

const PROJECT_SCOPE = Object.freeze({ projectId: 'project-bin-relink-project', revision: 1 });

test('a relink request retired before handoff never opens a native picker', async () => {
	const fixture = createHarness();
	let pickerCount = 0;
	await handoffLinkedVideoRelinkChoice({ actions: { projectBin: fixture.service } }, {
		chooseLinkedVideoOriginal: () => { pickerCount += 1; return null; },
		releaseLinkedVideoOriginal: () => assert.fail('No locator should have been chosen.'),
	}, 'bin-solo-video', PROJECT_SCOPE, () => false, () => assert.fail('No choice can be retained.'));
	assert.equal(pickerCount, 0);
});

test('one retained video choice dispatches at most once across repeated confirmations', async () => {
	const choices: RetainedLinkedVideoRelinkChoice[] = [];
	const relinks: unknown[] = [];
	const releases: unknown[] = [];
	await handoffLinkedVideoRelinkChoice({ actions: { projectBin: {
		classifyLinkedVideoRelink: () => 'changed-content',
		relinkLinkedVideo: (...args) => { relinks.push(args); return 'relinked'; },
	} } }, {
		chooseLinkedVideoOriginal: () => ({ ...FIRST_LOCATOR, file: changedVideoFile() }),
		releaseLinkedVideoOriginal: (reference) => { releases.push(reference); return true; },
	}, 'bin-solo-video', PROJECT_SCOPE, () => true, choice => { choices.push(choice); });
	const choice = choices[0]!;
	assert.deepEqual(await Promise.all([choice.apply(), choice.apply()]), ['relinked', 'relinked']);
	assert.equal(relinks.length, 1);
	await choice.discard();
	assert.deepEqual(releases, []);
});

test('discarding a retained video choice releases it once and prevents dispatch', async () => {
	const choices: RetainedLinkedVideoRelinkChoice[] = [];
	const releases: unknown[] = [];
	await handoffLinkedVideoRelinkChoice({ actions: { projectBin: {
		classifyLinkedVideoRelink: () => 'changed-content',
		relinkLinkedVideo: () => assert.fail('A discarded choice cannot be dispatched.'),
	} } }, {
		chooseLinkedVideoOriginal: () => ({ ...FIRST_LOCATOR, file: changedVideoFile() }),
		releaseLinkedVideoOriginal: (reference) => { releases.push(reference); return true; },
	}, 'bin-solo-video', PROJECT_SCOPE, () => true, choice => { choices.push(choice); });
	const choice = choices[0]!;
	await Promise.all([choice.discard(), choice.discard()]);
	await assert.rejects(choice.apply(), { name: 'AbortError' });
	assert.deepEqual(releases, [FIRST_LOCATOR]);
});

test('a stale changed-video confirmation releases the choice before a reassigned clip can relink', async () => {
	const fixture = createHarness();
	const choices: RetainedLinkedVideoRelinkChoice[] = [];
	const releases: unknown[] = [];
	let current = true;
	await handoffLinkedVideoRelinkChoice({ actions: { projectBin: fixture.service } }, {
		chooseLinkedVideoOriginal: () => ({ ...FIRST_LOCATOR, file: changedVideoFile() }),
		releaseLinkedVideoOriginal: (reference) => { releases.push(reference); return true; },
	}, 'bin-solo-video', PROJECT_SCOPE, () => current, choice => { choices.push(choice); });
	assert.equal(choices.length, 1);
	fixture.setProject({ ...fixture.project, projectBin: { clips: fixture.project.projectBin.clips.map(clip => (
		clip.id === 'bin-solo-video' ? { ...clip, sourceId: 'video-source' } : clip
	)) } });
	current = false;
	await assert.rejects(choices[0]!.apply(), { name: 'AbortError' });
	assert.deepEqual(releases, [FIRST_LOCATOR]);
	assert.deepEqual(fixture.relinks, []);
	assert.equal(fixture.publishCount, 0);
});

test('attributed changed-video refusal releases the UI-owned candidate without relink side effects', async () => {
	const fixture = createHarness({
		missing: false,
		attributedSourceIds: ['video-solo-source'],
	});
	const file = changedVideoFile();
	const releases: unknown[] = [];
	let accepted = false;

	await assert.rejects(handoffLinkedVideoRelinkChoice({
		actions: { projectBin: {
			classifyLinkedVideoRelink: (clipId, candidate) => (
				fixture.service.classifyLinkedVideoRelink(clipId, candidate)
			),
			relinkLinkedVideo: (clipId, candidate, locator, options) => (
				fixture.service.relinkLinkedVideo(clipId, candidate, locator, options)
			),
		} },
	}, {
		chooseLinkedVideoOriginal: async () => ({ ...FIRST_LOCATOR, file }),
		releaseLinkedVideoOriginal: async (reference) => { releases.push(reference); return true; },
	}, 'bin-solo-video', PROJECT_SCOPE, (scope) => scope === PROJECT_SCOPE, () => {
		accepted = true;
	}), /import.*new media.*attribution/iu);

	assert.equal(accepted, false);
	assert.deepEqual(releases, [FIRST_LOCATOR]);
	assert.deepEqual(fixture.order, ['binding']);
	assert.deepEqual(fixture.releases, []);
	assert.deepEqual(fixture.relinks, []);
	assert.equal(fixture.publishCount, 0);
});

test('an asynchronously rejected video relink remains controller-owned and is released only once', async () => {
	const storageFailure = new Error('linked-video storage rejected the candidate');
	const fixture = createHarness({
		missing: false,
		relink: async () => { throw storageFailure; },
	});
	const file = videoFile();
	const uiReleases: unknown[] = [];

	await assert.rejects(handoffLinkedVideoRelinkChoice({
		actions: { projectBin: {
			classifyLinkedVideoRelink: (clipId, candidate) => (
				fixture.service.classifyLinkedVideoRelink(clipId, candidate)
			),
			relinkLinkedVideo: (clipId, candidate, locator, options) => (
				fixture.service.relinkLinkedVideo(clipId, candidate, locator, options)
			),
		} },
	}, {
		chooseLinkedVideoOriginal: async () => ({ ...FIRST_LOCATOR, file }),
		releaseLinkedVideoOriginal: async (reference) => { uiReleases.push(reference); return true; },
	}, 'bin-solo-video', PROJECT_SCOPE, (scope) => scope === PROJECT_SCOPE, () => {
		throw new Error('An exact-content candidate cannot enter confirmation.');
	}), (error) => error === storageFailure);

	assert.deepEqual(uiReleases, []);
	assert.deepEqual(fixture.releases, [FIRST_LOCATOR]);
	assert.equal(fixture.relinks.length, 1);
	assert.equal(fixture.publishCount, 0);
});
