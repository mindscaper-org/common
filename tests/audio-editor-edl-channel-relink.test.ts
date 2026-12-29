/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isUnboundInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { unboundTimelineAudioSource } from '../src/common/editor/interchange-audio-binding.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;
const left = createFixtureSamples(74_000, (index) => (index % 53 - 51) / 64);
const right = createFixtureSamples(left.length, (index) => (index % 17 + 3) / 32);
const third = createFixtureSamples(left.length, (index) => -(index % 13 + 19) / 64);

function audio(channels: readonly Float32Array[], rate = sampleRate) {
	return new File([Uint8Array.from(encodeWav(channels, { sampleRate: rate, float: true }))], 'Dialogue.wav', { type: 'audio/wav' });
}

function edl(selector: 'A1' | 'A2' | 'AA') {
	return new File([`TITLE: Interview\n* FPS: 25\n001 AX ${selector} C 00:00:00:05 00:00:00:15 00:00:00:00 00:00:00:10\n* FROM CLIP: Dialogue.wav\n`], 'Dialogue.edl');
}

function documentOf(controller: { readonly project?: unknown }) {
	const { project } = controller;
	assert.ok(validateSoundscaperProject(project));
	const [clip] = project.clips;
	const [source] = project.sources;
	assert.ok(project.clips.length === 1 && clip?.kind === 'audio' && source?.kind === 'audio');
	return { project, clip, source };
}

for (const [selector, expected] of [['A1', [left]], ['A2', [right]], ['AA', [left, right]]] as const) {
	test(`CMX ${selector} Clip Relink preserves its physical selection from the full recording`, async context => {
		const { controller, store } = await controllerSession(context);
		const input = edl(selector);
		await openWorkspaceProjectFile(controller, input, () => assert.fail('Unexpected Scape open.'));
		const original = documentOf(controller);
		assert.ok(isUnboundInterchangeAudioSource(original.source));
		assert.equal(unboundTimelineAudioSource(original.project, original.clip.id)?.id, original.source.id);
		const companion = audio([left, right, third]);
		const { prepareReplacement, applyReplacement } = controller.actions.projectBin;
		const stage = await prepareReplacement(original.clip.id, companion, 'unbound-timeline-audio');
		assert.ok(stage && !stage.requiresChoice);
		assert.deepEqual(controller.project?.clips, original.project.clips);
		assert.equal(applyReplacement(stage.token), original.clip.id);
		const rebound = documentOf(controller);
		assert.notEqual(rebound.source.id, original.source.id);
		assert.deepEqual([rebound.source.sampleRate, rebound.source.frameCount, rebound.source.channelCount], [sampleRate, left.length, expected.length]);
		assert.deepEqual([rebound.clip.timelineStartFrame, rebound.clip.durationFrames, rebound.clip.sourceStartFrame, rebound.clip.sourceDurationFrames],
			[0, 19_200, 9_600, 19_200]);
		assert.equal(rebound.clip.id, original.clip.id);
		assert.deepEqual(rebound.project.tracks, original.project.tracks);
		const selected = await readCustodyPcm(store, rebound.source);
		for (const [index, plane] of selected.entries()) {
			assert.equal(plane.length, left.length);
			assert.equal(plane.findIndex((sample, frame) => !Object.is(sample, expected[index]![frame])), -1);
		}
		controller.actions.edit.undo();
		assert.deepEqual(controller.project?.clips, original.project.clips);
		assert.deepEqual(controller.project?.sources, original.project.sources);
	});
}

test('CMX A2 rejects missing planes and preserves an offline cut after short, off-clock or cancelled stages', async context => {
	const { controller, store } = await controllerSession(context);
	await openWorkspaceProjectFile(controller, edl('A2'), () => assert.fail('Unexpected Scape open.'));
	const { project, clip } = documentOf(controller);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const deleted = context.mock.method(store, 'deleteSource');
	const { prepareReplacement, cancelReplacement } = controller.actions.projectBin;
	await assert.rejects(prepareReplacement(clip.id, audio([left]), 'unbound-timeline-audio'), /original sample rate and channel layout/iu);
	assert.equal(writes.mock.callCount(), 0);
	for (const file of [audio([left.subarray(0, 28_799), right.subarray(0, 28_799)]), audio([left, right], 44_100)]) {
		await assert.rejects(prepareReplacement(clip.id, file, 'unbound-timeline-audio'), /original sample rate and channel layout/iu);
		assert.deepEqual(controller.project?.clips, project.clips);
		assert.deepEqual(controller.project?.sources, project.sources);
	}
	const stage = await prepareReplacement(clip.id, audio([left, right]), 'unbound-timeline-audio');
	assert.ok(stage && await cancelReplacement(stage.token));
	assert.equal(deleted.mock.callCount(), 3);
	for (const { arguments: [id] } of deleted.mock.calls) assert.equal(await store.getSourceMetadata(id), null);
	assert.deepEqual(controller.project?.clips, project.clips);
	assert.deepEqual(controller.project?.sources, project.sources);
});

test('CMX relinks all uses of the selected layout without altering a different view of the same recording', async context => {
	const { controller, store } = await controllerSession(context);
	const input = new File([`TITLE: Shared dialogue\n* FPS: 25
001 AX A2 C 00:00:00:05 00:00:00:15 00:00:00:00 00:00:00:10
* FROM CLIP: Dialogue.wav
002 AX A1 C 00:00:00:06 00:00:00:16 00:00:00:10 00:00:00:20
* FROM CLIP: Dialogue.wav
003 AX A2 C 00:00:00:07 00:00:00:17 00:00:00:20 00:00:01:05
* FROM CLIP: Dialogue.wav\n`], 'Shared dialogue.edl');
	await openWorkspaceProjectFile(controller, input, () => assert.fail('Unexpected Scape open.'));
	const original: unknown = controller.project;
	assert.ok(validateSoundscaperProject(original));
	const [first, different, second] = original.clips;
	assert.ok(first?.kind === 'audio' && different?.kind === 'audio' && second?.kind === 'audio');
	assert.equal(first.sourceId, second.sourceId);
	assert.notEqual(first.sourceId, different.sourceId);
	const source = original.sources.find(candidate => candidate.id === first.sourceId);
	assert.ok(isUnboundInterchangeAudioSource(source));
	const marker = source.opaqueExtensions['soundscaper.interchange'];
	const invalid = { ...original, sources: original.sources.map(candidate => candidate.id === source.id
		? { ...candidate, opaqueExtensions: { 'soundscaper.interchange': { ...marker, channelIndices: [0] } } } : candidate) };
	assert.equal(unboundTimelineAudioSource(invalid, first.id), null);
	const { prepareReplacement, applyReplacement } = controller.actions.projectBin;
	const stage = await prepareReplacement(first.id, audio([left, right]), 'unbound-timeline-audio');
	assert.ok(stage && !stage.requiresChoice);
	assert.equal(applyReplacement(stage.token), first.id);
	const repaired: unknown = controller.project;
	assert.ok(validateSoundscaperProject(repaired));
	const [rebound, untouched, sibling] = repaired.clips;
	assert.ok(rebound?.kind === 'audio' && untouched?.kind === 'audio' && sibling?.kind === 'audio');
	assert.notEqual(rebound.sourceId, first.sourceId);
	assert.equal(sibling.sourceId, rebound.sourceId);
	assert.deepEqual(untouched, different);
	assert.deepEqual(repaired.sources.find(candidate => candidate.id === different.sourceId), original.sources.find(candidate => candidate.id === different.sourceId));
	const audioSource = repaired.sources.find(candidate => candidate.id === rebound.sourceId);
	assert.ok(audioSource?.kind === 'audio');
	const [pcm] = await readCustodyPcm(store, audioSource);
	assert.equal(pcm?.findIndex((value, frame) => !Object.is(value, right[frame])), -1);
	controller.actions.edit.undo();
	assert.deepEqual(controller.project?.clips, original.clips);
	assert.deepEqual(controller.project?.sources, original.sources);
});
