/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeWav } from '../src/common/editor/wav.js';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

test('Smooth uses the full extent of one explicitly selected audio clip', async context => {
	const { controller, store } = await controllerSession(context);
	const input = new Float32Array(96);
	input[32] = 1;
	const bytes = Uint8Array.from(encodeWav([input], { sampleRate: 48_000, float: true }));
	await controller.actions.project.importFiles([new File([bytes], 'Click.wav', { type: 'audio/wav' })]);
	const { clips: [clip], sources: [source] } = clipboardProject(controller.project);
	assert.ok(clip?.kind === 'audio' && source?.kind === 'audio');
	controller.actions.timeline.selectClip(clip.id);
	assert.equal(controller.getSnapshot().selection, null);
	assert.deepEqual(controller.project?.selection.clipIds, [clip.id]);

	const result = await controller.actions.sampleEdit.smooth({ clipId: clip.id });
	assert.ok(result);
	const expected = new Float32Array(input);
	expected.set([1 / 9, 2 / 9, 3 / 9, 2 / 9, 1 / 9], 30);
	assertPcmChannelsEqual(await readCustodyPcm(store, result.source), [expected]);
	assertPcmChannelsEqual(await readCustodyPcm(store, source), [input]);
	assert.deepEqual(controller.project?.selection.clipIds, [clip.id]);
	controller.actions.edit.undo();
	assert.equal(clipboardProject(controller.project).clips[0]?.sourceId, source.id);
});

for (const view of ['waveform', 'spectrogram'] as const) test(`exact sample smoothing works in the zoomed-out ${view} view`, async context => {
	const { controller, store } = await controllerSession(context);
	const input = new Float32Array(96);
	input[16] = -.75;
	input[32] = 1;
	const bytes = Uint8Array.from(encodeWav([input], { sampleRate: 48_000, float: true }));
	await controller.actions.project.importFiles([new File([bytes], 'Click.wav', { type: 'audio/wav' })]);
	const project = clipboardProject(controller.project);
	const clip = project.clips[0], source = project.sources[0], track = project.tracks[0];
	assert.ok(clip?.kind === 'audio' && source?.kind === 'audio' && track);
	controller.actions.timeline.setZoom(100);
	controller.actions.timeline.setView(view);
	controller.actions.timeline.selectClip(clip.id);
	controller.actions.timeline.setSelection(30, 35, { trackIds: [track.id], clipIds: [clip.id] });
	assert.equal(controller.getSnapshot().sampleEdit.available, false);
	assert.throws(() => controller.actions.sampleEdit.setMode('pencil'), /Zoom in/u);
	await assert.rejects(async () => controller.actions.sampleEdit.pencil({ clipId: clip.id, points: [{ timelineFrame: 32, value: 0 }] }), /Zoom in/u);
	const undoDepth = controller.getSnapshot().history.undoEntries.length;
	await controller.actions.sampleEdit.smooth({ clipId: clip.id });
	const smoothed = clipboardProject(controller.project);
	const editedSource = smoothed.sources.find(candidate => candidate.id === smoothed.clips[0]?.sourceId);
	assert.ok(editedSource?.kind === 'audio');
	assert.notEqual(editedSource.id, source.id);
	const expected = new Float32Array(input);
	expected.set([1 / 9, 2 / 9, 3 / 9, 2 / 9, 1 / 9], 30);
	assertPcmChannelsEqual(await readCustodyPcm(store, editedSource), [expected], 'smoothed source');
	assertPcmChannelsEqual(await readCustodyPcm(store, source), [input], 'original source');
	assert.equal(controller.getSnapshot().history.undoEntries.length, undoDepth + 1);
	controller.actions.edit.undo();
	assert.equal(clipboardProject(controller.project).clips[0]?.sourceId, source.id);
	assert.equal(controller.getSnapshot().sampleEdit.available, false);
});
