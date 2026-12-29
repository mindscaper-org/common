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
const left = createFixtureSamples(sampleRate, (frame) => ((frame % 23) - 7) / 64);
const right = createFixtureSamples(sampleRate, (frame) => ((frame % 11) + 3) / 64);
const third = createFixtureSamples(sampleRate, (frame) => -((frame % 19) + 11) / 64);
const audio = (planes: readonly Float32Array[] = [left, right, third], rate = sampleRate) =>
	new File([Uint8Array.from(encodeWav(planes, { sampleRate: rate, float: true }))], 'Dialogue.wav', { type: 'audio/wav' });

function timeline(selectors: readonly string[], extra = ''): File {
	const clips = selectors.map((selector, index) => `<clip name="Dialog ${String(index + 1)}" offset="${String(index)}s" duration="1s">
		<audio ref="r2" srcID="1" srcCh="${selector}" ${extra} start="1/4s" duration="1/2s"/></clip>`).join('');
	return new File([`<?xml version="1.0" encoding="UTF-8"?>
		<fcpxml version="1.10"><resources><format id="r1" frameDuration="1/24s"/>
		<asset id="r2" hasAudio="1" audioSources="1" audioChannels="3" audioRate="48000" duration="1s">
		<media-rep kind="original-media" src="file:///Audio/Dialogue.wav"/></asset></resources>
		<library><event><project name="Selects"><sequence format="r1" audioRate="48k" audioLayout="stereo"><spine>
		${clips}</spine></sequence></project></event></library></fcpxml>`], 'Selects.fcpxml');
}

function projectOf(controller: { readonly project?: unknown }) {
	const { project } = controller;
	assert.ok(validateSoundscaperProject(project));
	return project;
}

for (const [selector, expected] of [['1', [left]], ['2', [right]], ['2,1', [right, left]], ['2,2', [right, right]], ['3,1,2', [third, left, right]]] as const) {
	test(`FCPXML Relink restores the authored ordered physical channels for srcCh="${selector}"`, async context => {
		const { controller, store } = await controllerSession(context);
		const file = timeline([selector]);
		await openWorkspaceProjectFile(controller, file, () => assert.fail('Unexpected Scape open.'));
		const offline = projectOf(controller);
		const [clip] = offline.clips;
		const [source] = offline.sources;
		assert.ok(clip?.kind === 'audio' && isUnboundInterchangeAudioSource(source));
		assert.equal(source.channelCount, expected.length);
		const { prepareReplacement, applyReplacement } = controller.actions.projectBin;
		const original = audio();
		const stage = await prepareReplacement(clip.id, original, 'unbound-timeline-audio');
		assert.ok(stage && !stage.requiresChoice);
		assert.deepEqual(controller.project?.clips, offline.clips);
		assert.equal(applyReplacement(stage.token), clip.id);
		const rebound = projectOf(controller);
		const [newSource] = rebound.sources;
		const [newClip] = rebound.clips;
		assert.ok(newSource?.kind === 'audio' && newClip?.kind === 'audio');
		assert.equal(newClip.id, clip.id);
		assert.deepEqual([newClip.timelineStartFrame, newClip.durationFrames, newClip.sourceStartFrame, newClip.sourceDurationFrames],
			[clip.timelineStartFrame, 24_000, 12_000, 24_000]);
		assert.deepEqual([newSource.sampleRate, newSource.frameCount, newSource.channelCount], [sampleRate, left.length, expected.length]);
		assert.deepEqual(rebound.mixer, offline.mixer);
		const assertSelectedPlanes = async (stored: Parameters<typeof readCustodyPcm>[1]) => {
			const pcm = await readCustodyPcm(store, stored);
			assert.equal(pcm.length, expected.length);
			for (const [index, plane] of pcm.entries()) {
				assert.equal(plane.length, left.length);
				assert.equal(plane.findIndex((value, frame) => !Object.is(value, expected[index]![frame])), -1);
			}
		};
		await assertSelectedPlanes(newSource);
		controller.actions.edit.undo();
		assert.deepEqual(controller.project?.clips, offline.clips);
		assert.deepEqual(controller.project?.sources, offline.sources);
		assert.deepEqual(controller.project?.mixer, offline.mixer);
		await controller.actions.project.openInterchange(file, { mediaFiles: [original] });
		const [direct] = projectOf(controller).sources;
		assert.ok(direct?.kind === 'audio');
		await assertSelectedPlanes(direct);
	});
}

test('FCPXML Relink reuses matching ordered views and leaves other authored views offline', async context => {
	const { controller, store } = await controllerSession(context);
	await openWorkspaceProjectFile(controller, timeline(['2,1', '1,2', '2,1']), () => assert.fail('Unexpected Scape open.'));
	const before = projectOf(controller);
	const [first, different, second] = before.clips;
	assert.ok(first?.kind === 'audio' && different?.kind === 'audio' && second?.kind === 'audio');
	const source = before.sources.find(candidate => candidate.id === first.sourceId);
	assert.ok(isUnboundInterchangeAudioSource(source));
	assert.equal(source.id, second.sourceId);
	assert.notEqual(source.id, different.sourceId);
	const marker = source.opaqueExtensions['soundscaper.interchange'];
	const invalid = { ...before, sources: before.sources.map(candidate => candidate.id === source.id
		? { ...candidate, opaqueExtensions: { 'soundscaper.interchange': { ...marker, channelIndices: [0, 1] } } } : candidate) };
	const missingSelection = { ...before, sources: before.sources.map(candidate => candidate.id === source.id
		? { ...candidate, opaqueExtensions: { 'soundscaper.interchange': { ...marker, channelIndices: undefined } } } : candidate) };
	assert.equal(unboundTimelineAudioSource(invalid, first.id), null);
	assert.equal(unboundTimelineAudioSource(missingSelection, first.id), null);
	const { prepareReplacement, applyReplacement } = controller.actions.projectBin;
	const stage = await prepareReplacement(first.id, audio(), 'unbound-timeline-audio');
	assert.ok(stage && !stage.requiresChoice);
	assert.equal(applyReplacement(stage.token), first.id);
	const repaired = projectOf(controller);
	const [rebound, untouched, sibling] = repaired.clips;
	assert.ok(rebound?.kind === 'audio' && untouched?.kind === 'audio' && sibling?.kind === 'audio');
	assert.notEqual(rebound.sourceId, first.sourceId);
	assert.equal(sibling.sourceId, rebound.sourceId);
	assert.deepEqual(untouched, different);
	assert.deepEqual(repaired.sources.find(candidate => candidate.id === different.sourceId), before.sources.find(candidate => candidate.id === different.sourceId));
	const selected = repaired.sources.find(candidate => candidate.id === rebound.sourceId);
	assert.ok(selected?.kind === 'audio');
	const [selectedRight, selectedLeft] = await readCustodyPcm(store, selected);
	assert.equal(selectedRight?.findIndex((value, frame) => !Object.is(value, right[frame])), -1);
	assert.equal(selectedLeft?.findIndex((value, frame) => !Object.is(value, left[frame])), -1);
	controller.actions.edit.undo();
	assert.deepEqual(controller.project?.clips, before.clips);
	assert.deepEqual(controller.project?.sources, before.sources);
});

test('FCPXML Relink retires incomplete, off-clock and cancelled original stages', async context => {
	const { controller, store } = await controllerSession(context);
	await openWorkspaceProjectFile(controller, timeline(['2']), () => assert.fail('Unexpected Scape open.'));
	const before = projectOf(controller);
	const [clip] = before.clips;
	assert.ok(clip);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const deleted = context.mock.method(store, 'deleteSource');
	const { prepareReplacement, cancelReplacement } = controller.actions.projectBin;
	await assert.rejects(prepareReplacement(clip.id, audio([left]), 'unbound-timeline-audio'), /original sample rate and channel layout/iu);
	assert.equal(writes.mock.callCount(), 0);
	for (const file of [audio([left.subarray(0, 35_999), right.subarray(0, 35_999)]), audio([left, right], 44_100)]) {
		await assert.rejects(prepareReplacement(clip.id, file, 'unbound-timeline-audio'), /original sample rate and channel layout/iu);
		assert.deepEqual(controller.project, before);
	}
	const stage = await prepareReplacement(clip.id, audio(), 'unbound-timeline-audio');
	assert.ok(stage && await cancelReplacement(stage.token));
	assert.equal(deleted.mock.callCount(), 3);
	for (const { arguments: [id] } of deleted.mock.calls) assert.equal(await store.getSourceMetadata(id), null);
	assert.deepEqual(controller.project, before);
});

test('FCPXML avoids guessing at unsupported output remaps or invalid authored selectors', async context => {
	const { controller } = await controllerSession(context);
	for (const file of [timeline(['2'], 'outCh="1"'), timeline(['bogus'])]) {
		const result: unknown = await openWorkspaceProjectFile(controller, file, () => assert.fail('Unexpected Scape open.'));
		assert.ok(result && typeof result === 'object' && 'report' in result && result.report && typeof result.report === 'object');
		const rows: unknown = Reflect.get(result.report, 'items');
		assert.ok(Array.isArray(rows) && rows.some(row => row?.code === 'fcpxml.audio-components-omitted'));
		const project = projectOf(controller);
		assert.deepEqual(project.clips, []);
		assert.deepEqual(project.sources, []);
	}
});
