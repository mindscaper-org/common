/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { RecordingControllerFactoryOptions } from '../src/common/editor/controller/recording/recording-transaction-types.ts';
import { createRecordingCapturePool } from '../src/common/editor/recording.js';
import { RecordingRecoveryJournalRepository } from '../src/common/editor/storage/recording-recovery-journal-repository.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import {
	createMockStream, createMockTrack, createRecordingControllerFactory, createRecordingEngine,
} from './helpers/audio-editor-recording-controller-harness.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

type Recorder = RecordingControllerFactoryOptions & {
	readonly startOptions?: Readonly<{ readonly startFrame?: number; readonly stopFrame?: number }>;
};

for (const { name, routed, capture, failSave } of [
	{ name: 'one complete default-input take', routed: false, capture: [0] },
	{ name: 'complete takes on both armed routes', routed: true, capture: [0, 1] },
	{ name: 'a complete take on the second route only', routed: true, capture: [1] },
	{ name: 'zero captured PCM', routed: true, capture: [] },
	{ name: 'PCM with a failed project save', routed: false, capture: [0], failSave: true },
]) {
	test(`late Timer activation reports the durable outcome for ${name}`, async t => {
		const clock = { now: Date.UTC(2030, 0, 2, 3, 4, 5) };
		const timers = new Map<number, () => unknown>();
		let nextTimer = 0;
		const defaultInput = createMockStream([createMockTrack('audio', { channelCount: 1 })]);
		const secondInput = createMockStream([createMockTrack('audio', { channelCount: 1 })]);
		const hardware = new Map([['default', defaultInput], ['interface', secondInput]]);
		const pool = createRecordingCapturePool({
			async requestHardwareInput({ deviceId }: Readonly<{ deviceId: string }>) {
				const stream = hardware.get(deviceId);
				assert.ok(stream);
				return stream;
			},
		});
		const engine = createRecordingEngine();
		const recorders: Recorder[] = [];
		const { controller, store } = await controllerSession(t, {
			engine: engine as unknown as NonNullable<Parameters<typeof controllerSession>[1]>['engine'],
			recordingCapturePool: pool,
			recordingControllerFactory: createRecordingControllerFactory(recorders),
			now: () => clock.now,
			setTimeout: callback => { timers.set(++nextTimer, callback); return nextTimer; },
			clearTimeout: number => { timers.delete(number); },
		});
		const draft = controller.getSnapshot().project;
		assert.ok(validateSoundscaperProject(draft));
		const firstTrackId = draft.tracks[0]?.id;
		assert.ok(firstTrackId);
		const trackIds = [firstTrackId];
		if (routed) {
			const secondTrack = controller.actions.track.addMono({ name: 'Second capture input', armed: true });
			assert.ok(typeof secondTrack === 'string');
			trackIds.push(secondTrack);
			await controller.actions.recording.setTrackInput(firstTrackId, { kind: 'device', deviceId: 'default', channelStart: 0, channelCount: 1 });
			await controller.actions.recording.setTrackInput(secondTrack, { kind: 'device', deviceId: 'interface', channelStart: 0, channelCount: 1 });
		}
		const start = clock.now + 5_000;
		const end = start + 10;
		assert.ok(await controller.actions.recording.schedule(start, { ...(routed ? {} : { trackId: firstTrackId }), endTimeMs: end }));
		const activate = [...timers.values()].at(-1);
		assert.ok(activate);
		assert.equal(recorders.length, routed ? 2 : 1);
		const pcmForIndex = (index: number) => createFixtureSamples(480, (frame) => (frame % 8) * (index ? -.125 : .125));
		for (const index of capture) {
			const recorder = recorders.find(value => value.stream === (index === 0 ? defaultInput : secondInput));
			const { startFrame, stopFrame } = recorder?.startOptions ?? {};
			assert.ok(recorder && startFrame !== undefined && stopFrame !== undefined && stopFrame - startFrame === 480);
			const pcm = pcmForIndex(index);
			await recorder.onChunk({ frameStart: startFrame, frames: pcm.length, channels: [pcm] });
		}
		const saveFailure = new Error('The saved project could not accept this take');
		const rejectSave = async () => { throw saveFailure; };
		const rejectFenced = failSave && t.mock.method(store, 'saveProjectIfCurrentWithWriteFence', rejectSave);
		const rejectDirect = failSave && t.mock.method(store, 'saveProject', rejectSave);
		try {
			clock.now = end + 1;
			await activate();
			assert.equal(engine.playCalls, 0, 'backing playback never starts after the authored end');
			assert.equal(controller.getSnapshot().recording, false);
			const persisted = await store.loadProject(draft.id);
			assert.ok(validateSoundscaperProject(persisted));
			assert.equal(persisted.clips.length, failSave ? 0 : capture.length, 'durable capture outcome before a separate save');
			const journal = await new RecordingRecoveryJournalRepository(store.analysisRepository).load(draft.id);
			if (failSave) assert.equal(journal?.lanes[0]?.segments.length, 1, 'a failed save retains its PCM recovery checkpoint');
			else assert.equal(journal, null, 'the completed timer retires its recovery journal');
			for (const index of failSave ? [] : capture) {
				const track: unknown = persisted.tracks.find(value => value.id === trackIds[index]);
				assert.ok(track && typeof track === 'object' && 'clipIds' in track && Array.isArray(track.clipIds));
				const clipIds: readonly unknown[] = track.clipIds;
				const clip: unknown = persisted.clips.find(value => clipIds.includes(value.id));
				assert.ok(clip && typeof clip === 'object' && 'kind' in clip && clip.kind === 'audio'
					&& 'sourceId' in clip && typeof clip.sourceId === 'string');
				assert.deepEqual((await store.readSourceChunk(clip.sourceId, 0))?.channels[0], pcmForIndex(index));
			}
			const status = controller.getSnapshot().status;
			if (failSave) assert.ok(status?.message?.includes(saveFailure.message), status?.message ?? undefined);
			else if (capture.length === 0) assert.match(status?.message ?? '', /recording could not start within the scheduled time window/iu);
			else assert.equal(status?.state, 'success', status?.message ?? undefined);
		} finally {
			if (rejectFenced) rejectFenced.mock.restore();
			if (rejectDirect) rejectDirect.mock.restore();
		}
	});
}
