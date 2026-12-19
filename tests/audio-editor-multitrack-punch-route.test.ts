/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { RecordingControllerFactoryOptions } from '../src/common/editor/controller/recording/recording-transaction-types.ts';
import { formatPresentationMessage, localizedErrorMessage } from '../src/common/i18n/presentation-message.ts';
import {
	createAudioEditorController, createCapturePool, createFfmpegStub, createMockStream,
	createMockTrack, createProjectStore, createRecordingControllerFactory, createRecordingEngine,
} from './helpers/audio-editor-recording-controller-harness.js';

test('Punch Again waits for the missing assignment and retries on both remembered tracks', async () => {
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: 'punch-removed-route' });
	const created: RecordingControllerFactoryOptions[] = [];
	type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;
	const controller = createAudioEditorController(null, { store,
		engine: createRecordingEngine() as unknown as Options['engine'], ffmpeg: createFfmpegStub() as unknown as Options['ffmpeg'],
		recordingCapturePool: createCapturePool({ hardware: { default: () => createMockStream([createMockTrack('audio', { channelCount: 2 })]) } }) as unknown as Options['recordingCapturePool'],
		recordingControllerFactory: createRecordingControllerFactory(created) });
	try {
		await controller.ready;
		const voice = controller.getSnapshot().project?.tracks?.[0]?.id;
		assert.ok(voice);
		controller.actions.track.update(voice, { armed: true, name: 'Voice' });
		const room = controller.actions.track.add({ armed: true, name: 'Room' });
		assert.ok(room);
		const unassigned = controller.actions.track.add({ armed: true });
		assert.ok(unassigned);
		const route = { kind: 'device', deviceId: 'default', channelCount: 1 } as const;
		await controller.actions.recording.setTrackInput(voice, { ...route, channelStart: 0 });
		await controller.actions.recording.setTrackInput(room, { ...route, channelStart: 1 });
		await controller.actions.recording.setTrackInput(unassigned, null);
		const chunk = { frameStart: 0, frames: 4096, channels: [new Float32Array(4096).fill(.25), new Float32Array(4096).fill(.5)] };
		controller.actions.timeline.setExactSelection(0, 4096, { trackIds: [voice, room, unassigned] });
		await controller.actions.recording.start({ multitrack: true });
		await created[0]!.onChunk(chunk);
		await controller.actions.recording.stop();
		assert.equal(controller.getSnapshot().project?.clips.length, 2);
		await controller.actions.recording.setTrackInput(room, null);
		await assert.rejects(controller.actions.recording.punchAgain(), (error: unknown) => {
			const diagnostic = localizedErrorMessage(error);
			assert.ok(diagnostic);
			assert.equal(diagnostic?.key, 'punchInputAssignmentNamed');
			assert.deepEqual(diagnostic.parameters, { tracks: 'Room' });
			assert.equal(formatPresentationMessage({ punchInputAssignmentNamed: 'Eingang zuweisen für {tracks}' }, diagnostic),
				'Eingang zuweisen für Room');
			return true;
		});
		assert.equal(created.length, 1);
		await controller.actions.recording.setTrackInput(voice, null);
		await assert.rejects(controller.actions.recording.punchAgain(), (error: unknown) => {
			const diagnostic = localizedErrorMessage(error);
			assert.ok(diagnostic);
			assert.equal(diagnostic.key, 'punchInputAssignmentNamed');
			assert.deepEqual(diagnostic.parameters, { tracks: 'Voice, Room' });
			return true;
		});
		await controller.actions.recording.setTrackInput(voice, { ...route, channelStart: 0 });
		controller.actions.track.update(unassigned, { name: 'Room' });
		await assert.rejects(controller.actions.recording.punchAgain(), (error: unknown) => {
			assert.equal(localizedErrorMessage(error)?.key, 'punchInputAssignmentRequired');
			return true;
		});

		await controller.actions.recording.setTrackInput(room, { ...route, channelStart: 1 });
		assert.equal(await controller.actions.recording.punchAgain(), true);
		await created[1]!.onChunk(chunk);
		await controller.actions.recording.stop();
		const project = controller.getSnapshot().project;
		assert.ok(Array.isArray(project?.clips));
		assert.deepEqual(project.tracks?.map(track => [track.id, 'clipIds' in track && Array.isArray(track.clipIds) ? track.clipIds.length : 0]),
			[[voice, 1], [room, 1], [unassigned, 0]]);
		assert.equal(project.clips.length, 2);
	} finally { await controller.dispose(); }
});

for (const stage of ['acquire', 'capture'] as const) test(`Punch Again waits for the assigned hardware after a ${stage} failure`, async () => {
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: `punch-unavailable-${stage}` });
	const created: RecordingControllerFactoryOptions[] = [];
	const failures = new Set<string>();
	const hardware = createCapturePool({ hardware: {
		default: () => createMockStream([createMockTrack('audio', { channelCount: 2 })]),
		room: () => createMockStream([createMockTrack('audio', { channelCount: 1 })]),
	}, hardwareFailures: failures });
	let captureFails = false;
	const createRecorder = createRecordingControllerFactory(created);
	type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;
	const controller = createAudioEditorController(null, { store,
		engine: createRecordingEngine() as unknown as Options['engine'], ffmpeg: createFfmpegStub() as unknown as Options['ffmpeg'],
		recordingCapturePool: hardware as unknown as Options['recordingCapturePool'],
		recordingControllerFactory: async options => {
			if (captureFails && options.channelCount === 1) throw new Error('The room input closed while preparing capture.');
			return createRecorder(options);
		} });
	try {
		await controller.ready;
		const voice = controller.getSnapshot().project?.tracks?.[0]?.id;
		assert.ok(voice);
		controller.actions.track.update(voice, { armed: true, name: 'Voice' });
		const room = controller.actions.track.add({ armed: true, name: 'Room' });
		assert.ok(room);
		await controller.actions.recording.setTrackInput(voice, { kind: 'device', deviceId: 'default', channelStart: 0, channelCount: 2 });
		await controller.actions.recording.setTrackInput(room, { kind: 'device', deviceId: 'room', channelStart: 0, channelCount: 1 });
		const chunk = { frameStart: 0, frames: 4096, channels: [new Float32Array(4096).fill(.25), new Float32Array(4096).fill(.5)] };
		controller.actions.timeline.setExactSelection(0, 4096, { trackIds: [voice, room] });
		await controller.actions.recording.start({ multitrack: true });
		for (const input of created) await input.onChunk({ ...chunk, channels: chunk.channels.slice(0, input.channelCount) });
		await controller.actions.recording.stop();
		const projectBefore = controller.getSnapshot().project;
		assert.ok(projectBefore);
		assert.equal(projectBefore?.clips.length, 2);
		hardware.releaseHardware('room');
		if (stage === 'acquire') failures.add('room');
		else captureFails = true;
		await assert.rejects(controller.actions.recording.punchAgain(), (error: unknown) => {
			const diagnostic = localizedErrorMessage(error);
			assert.ok(diagnostic);
			assert.equal(diagnostic?.key, 'punchInputUnavailableNamed');
			assert.deepEqual(diagnostic.parameters, { tracks: 'Room' });
			return true;
		});
		assert.deepEqual(controller.getSnapshot().project?.clips, projectBefore.clips);
		assert.ok(created.slice(2).every(input => !Object.hasOwn(input, 'startOptions')));

		failures.clear();
		captureFails = false;
		assert.equal(await controller.actions.recording.punchAgain(), true);
		for (const input of created.slice(-2)) await input.onChunk({ ...chunk, channels: chunk.channels.slice(0, input.channelCount) });
		await controller.actions.recording.stop();
		const tracks = controller.getSnapshot().project?.tracks;
		assert.ok(tracks);
		assert.deepEqual(tracks.map(track => 'clipIds' in track && Array.isArray(track.clipIds) ? track.clipIds.length : 0), [1, 1]);
	} finally { await controller.dispose(); }
});

test('Punch Again does not substitute the default input after removing the single remembered route', async () => {
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: 'punch-single-routed' });
	const created: RecordingControllerFactoryOptions[] = [];
	const hardware = createCapturePool({ hardware: {
		default: () => createMockStream([createMockTrack('audio', { channelCount: 2 })]),
		room: () => createMockStream([createMockTrack('audio', { channelCount: 1 })]),
	} });
	type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;
	const controller = createAudioEditorController(null, { store,
		engine: createRecordingEngine() as unknown as Options['engine'], ffmpeg: createFfmpegStub() as unknown as Options['ffmpeg'],
		recordingCapturePool: hardware as unknown as Options['recordingCapturePool'],
		recordingControllerFactory: createRecordingControllerFactory(created) });
	try {
		await controller.ready;
		const room = controller.getSnapshot().project?.tracks?.[0]?.id;
		assert.ok(room);
		controller.actions.track.update(room, { armed: true, name: 'Room' });
		const route = { kind: 'device', deviceId: 'room', channelStart: 0, channelCount: 1 } as const;
		await controller.actions.recording.setTrackInput(room, route);
		controller.actions.timeline.setExactSelection(0, 4096, { trackIds: [room] });
		await controller.actions.recording.start({ multitrack: true });
		await created[0]!.onChunk({ frameStart: 0, frames: 4096, channels: [new Float32Array(4096).fill(.5)] });
		await controller.actions.recording.stop();
		await controller.actions.recording.setTrackInput(room, null);
		const before = hardware.hardwareRequests.length;
		await assert.rejects(controller.actions.recording.punchAgain(), (error: unknown) => {
			assert.equal(localizedErrorMessage(error)?.key, 'punchInputAssignmentNamed');
			return true;
		});
		assert.deepEqual(hardware.hardwareRequests.slice(before), []);
		assert.equal(created.length, 1);
		await controller.actions.recording.setTrackInput(room, route);
		assert.equal(await controller.actions.recording.punchAgain(), true);
		await controller.actions.recording.stop();
	} finally { await controller.dispose(); }
});
