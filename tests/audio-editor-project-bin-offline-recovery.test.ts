/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { clipFixture, createHarness, projectFixture } from './helpers/project-bin-service-harness.ts';
import { deferred } from './helpers/async-test-control.ts';

test('Project Bin recovers only the selected source before auditioning it', async () => {
	const fixture = recoveryFixture();
	const audition = fixture.harness.service.playPauseProjectBinClip('selected');
	assert.equal(fixture.harness.preview, null);
	assert.equal(fixture.harness.playbackStopCount, 0);
	fixture.available.resolve();
	assert.equal((await audition).state, 'playing');
	assert.equal(fixture.harness.playbackStopCount, 1);
	assert.deepEqual(fixture.requests, [['selected-audio']]);
	assert.deepEqual([...fixture.harness.missingSourceIds], ['other-audio']);
});

test('place waits for the selected source and keeps the requested destination', async () => {
	let playhead = 320;
	const fixture = recoveryFixture({ getPositionFrames: () => playhead });
	const placement = fixture.harness.service.placeProjectBinClip('selected', { trackId: 'track' });
	assert.equal(fixture.harness.commits.length, 0);
	playhead = 999;
	fixture.available.resolve();
	const placedClipId = await placement;
	assert.deepEqual(fixture.requests, [['selected-audio']]);
	assert.match(placedClipId ?? '', /^clip-/u);
	const command = fixture.harness.commits[0]?.command;
	assert.equal(command?.type, 'project-bin/place');
	assert.equal(command?.timelineStartFrame, 320);
	assert.equal(fixture.harness.commits[0]?.selection?.selectTrackId, 'track');
});

test('an original that stays offline retains its diagnostic without publishing preview or placement', async () => {
	const fixture = recoveryFixture({ restored: false });
	fixture.available.resolve();
	await assert.rejects(fixture.harness.service.playPauseProjectBinClip('selected'), /Local sources missing/u);
	await assert.rejects(async () => fixture.harness.service.placeProjectBinClip('selected'), /Local sources missing/u);
	assert.deepEqual(fixture.requests, [['selected-audio'], ['selected-audio']]);
	assert.equal(fixture.harness.preview, null);
	assert.equal(fixture.harness.playbackStopCount, 0);
	assert.equal(fixture.harness.commits.length, 0);
});

test('a linked picture and companion must both be ready for placement', async () => {
	const requests: string[][] = [];
	const project = projectFixture({
		projectBinClips: [
			clipFixture({ id: 'picture', kind: 'video', sourceId: 'video', binItemId: 'pair' }),
			clipFixture({ id: 'companion', sourceId: 'audio', binItemId: 'pair' }),
		],
		sources: [{ id: 'video', kind: 'video' }, { id: 'audio', kind: 'audio' }],
	});
	let pictureReady = false;
	const harness: ReturnType<typeof createHarness> = createHarness(project, {
		recoverOfflineSources: async (_signal, sourceIds) => {
			requests.push([...sourceIds]);
			harness.missingSourceIds.delete('audio');
			if (pictureReady) harness.missingSourceIds.delete('video');
		},
	});
	harness.missingSourceIds.add('audio');
	harness.missingSourceIds.add('video');
	await assert.rejects(async () => harness.service.placeProjectBinClip('picture'), /Local sources missing/u);
	assert.equal(harness.commits.length, 0);
	pictureReady = true;
	await harness.service.placeProjectBinClip('picture');
	assert.deepEqual(requests, [['video', 'audio'], ['video']]);
	const command = harness.commits[0]?.command;
	assert.equal(command?.type, 'batch');
	if (command?.type !== 'batch') assert.fail('Expected paired placement in a single batch.');
	const placement = command.commands.find((entry) => entry.type === 'project-bin/place');
	if (placement?.type !== 'project-bin/place') assert.fail('Expected a Project Bin placement command.');
	assert.equal(placement.placements?.length, 2);
});

test('Stop cancels recovery before the audition can take over transport', async () => {
	const fixture = recoveryFixture();
	const preview = fixture.harness.service.playPauseProjectBinClip('selected');
	const aborted = assert.rejects(preview, { name: 'AbortError' });
	await fixture.harness.service.stopProjectBinPreview();
	assert.equal(fixture.signals[0]?.aborted, true);
	fixture.available.resolve();
	await aborted;
	assert.equal(fixture.harness.preview, null);
	assert.equal(fixture.harness.playbackStopCount, 0);
});

test('an audition request for a different item supersedes pending recovery', async () => {
	const fixture = recoveryFixture();
	fixture.harness.missingSourceIds.delete('other-audio');
	const older = fixture.harness.service.playPauseProjectBinClip('selected');
	const aborted = assert.rejects(older, { name: 'AbortError' });
	const newer = await fixture.harness.service.playPauseProjectBinClip('other');
	fixture.available.resolve();
	await aborted;
	assert.equal(newer.clipId, 'other');
	assert.equal(fixture.harness.preview, newer);
	assert.equal(fixture.harness.playbackStopCount, 1);
});

test('placement recovery cannot commit to an edited or reopened project', async () => {
	for (const change of ['edit', 'reopen'] as const) {
		const fixture = recoveryFixture();
		const aborted = assert.rejects(async () => fixture.harness.service.placeProjectBinClip('selected'), { name: 'AbortError' });
		const project = fixture.harness.project;
		if (change === 'edit') fixture.harness.replaceImportedDocument({ ...project, revision: project.revision + 1 });
		else fixture.harness.switchProject(project);
		fixture.available.resolve();
		await aborted;
		assert.equal(fixture.harness.commits.length, 0);
	}
});

function recoveryFixture({
	getPositionFrames, restored = true,
}: Readonly<{ getPositionFrames?: () => number; restored?: boolean }> = {}) {
	const available = deferred<void>();
	const requests: string[][] = [];
	const signals: AbortSignal[] = [];
	const harness: ReturnType<typeof createHarness> = createHarness(projectFixture({
		projectBinClips: [
			clipFixture({ id: 'selected', sourceId: 'selected-audio', binItemId: 'selected-item' }),
			clipFixture({ id: 'other', sourceId: 'other-audio', binItemId: 'other-item' }),
		],
	}), {
		getPositionFrames,
		recoverOfflineSources: async (signal, sourceIds) => {
			requests.push([...sourceIds]);
			signals.push(signal);
			await available.promise;
			signal.throwIfAborted();
			if (restored) for (const id of sourceIds) harness.missingSourceIds.delete(id);
		},
	});
	harness.missingSourceIds.add('selected-audio');
	harness.missingSourceIds.add('other-audio');
	return { harness, available, requests, signals };
}
