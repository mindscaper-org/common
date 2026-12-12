/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { clipFixture, createHarness, projectFixture } from './helpers/project-bin-service-harness.ts';

const initial = () => ({ ...projectFixture({ id: 'frames', projectBinClips: [clipFixture({ binItemId: 'item' })] }),
	schemaFamily: 'framescaper', schemaVersion: 1 });

void test('Project Bin preview cannot activate an old clip after switching projects', async () => {
	const harness = createHarness(initial());
	const starting = harness.service.playPauseProjectBinClip('clip');
	harness.switchProject({ ...initial(), id: 'replacement', projectBin: { clips: [] } });
	await assert.rejects(starting, { name: 'AbortError' });
	assert.equal(harness.preview, null);
	assert.equal(harness.playbackStopCount, 0);
});

void test('stopping a Project Bin preview retires starts that are still waiting to activate', async () => {
	const harness = createHarness(initial());
	const starting = harness.service.playPauseProjectBinClip('clip');
	assert.equal(await harness.service.stopProjectBinPreview(), false);
	await assert.rejects(starting, { name: 'AbortError' });
	assert.equal(harness.preview, null);
	assert.equal((await harness.service.playPauseProjectBinClip('clip')).state, 'playing');
});

void test('Project Bin playback does not claim transport when the editor becomes busy during admission', async () => {
	let blocked = false;
	const harness = createHarness(initial(), { previewBlocked: () => blocked });
	const starting = harness.service.playPauseProjectBinClip('clip');
	blocked = true;
	await assert.rejects(starting, { name: 'AbortError' });
	assert.equal(harness.preview, null);
	assert.equal(harness.playbackStopCount, 0);
});
