/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { RecordingControllerFactoryOptions } from '../src/common/editor/controller/recording/recording-transaction-types.ts';
import { createRecordingCapturePool } from '../src/common/editor/recording.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { waitFor } from './helpers/async-test-control.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createMockStream, createMockTrack } from './helpers/audio-editor-recording-controller-harness.js';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;

async function exactWarpCapture(context: TestContext, recording?: Pick<NonNullable<Parameters<typeof controllerSession>[1]>,
	'recordingCapturePool' | 'recordingControllerFactory'>) {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine({ audioWarpRealtimeAcceleration: false });
	const { controller, store } = await controllerSession(context, { ...recording, engine,
		engineFactory: options => native.createEngine({ ...options, audioWarpRealtimeAcceleration: false }) });
	const samples = createFixtureSamples(6 * sampleRate, (i) => .23 * Math.sin(2 * Math.PI * 440 * i / sampleRate));
	const file = new File([Uint8Array.from(encodeWav([samples], { sampleRate, float: true }))], 'Two exact Warp windows.wav', { type: 'audio/wav' });
	await controller.actions.project.importFiles([file], { destination: 'timeline' });
	const [clip] = clipboardProject(controller.project).clips;
	assert.ok(clip?.kind === 'audio');
	controller.actions.timeline.selectClip(clip.id);
	await controller.actions.audioWarp.createIdentityMap();
	await controller.actions.audioWarp.addMarker({ outer: 24_000, source: 36_000 });
	assert.equal(engine.getAudioWarpRenderStatus().path, 'exact-offline');
	const clock = await engine.getAudioContext();
	assert.ok(clock instanceof AudioContext);
	const starts: Array<{ when: number; offset: number; duration: number; bufferFrames: number; readonly rate: number; loop: boolean }> = [];
	const create = clock.createBufferSource.bind(clock);
	context.mock.method(clock, 'createBufferSource', () => {
		const source = create();
		const playbackRate = source.playbackRate;
		const start = source.start.bind(source);
		context.mock.method(source, 'start', (when = 0, offset = 0, duration?: number) => {
			assert.ok(source.buffer);
			// The native rate getter reflects the latest render quantum, which can precede this start.
			starts.push({ when, offset, duration: duration ?? source.buffer.duration - offset,
				bufferFrames: source.buffer.length, get rate() { return playbackRate.value; }, loop: source.loop });
			if (duration === undefined) start(when, offset); else start(when, offset, duration);
		});
		return source;
	});
	return { controller, store, engine, clock, starts };
}

test('stock naive speed keeps adjacent exact Warp windows contiguous and pauses through Play', async context => {
	const { controller, engine, starts } = await exactWarpCapture(context);
	try {
		controller.actions.transport.seek(4_800);
		assert.equal(await controller.actions.transport.playAtSpeed(2), true);
		await waitFor(() => starts.length === 2, 'following exact Warp window');
		const [first, second] = starts;
		assert.ok(first && second);
		assert.equal(engine.getState().playbackRate, 2);
		assert.equal(engine.getState().playbackStartFrame, 4_800);
		assert.equal(engine.getState().playbackEndFrame, 6 * sampleRate);
		await waitFor(() => first.rate === 2 && second.rate === 2, 'native rate on both exact Warp windows');
		assert.equal(first.bufferFrames, 5 * sampleRate);
		assert.equal(second.bufferFrames, 43_200);
		assert.ok(Math.abs(second.when - first.when - first.duration / 2) < 1 / sampleRate);
		await controller.actions.transport.playPause();
		assert.equal(engine.getState().state, 'paused');
		controller.actions.transport.seek(5 * sampleRate + 24_000);
		await controller.actions.transport.playPause();
		assert.equal(engine.getState().playbackStartFrame, 5 * sampleRate + 24_000);
		const resumed = starts.at(-1);
		assert.ok(resumed);
		await waitFor(() => resumed.rate === 2, 'native rate on the resumed Warp window');
		assert.equal(resumed.bufferFrames, 24_000);
	} finally { await controller.actions.transport.stop(); }
});

test('explicit unity Play at Speed toggles exact Warp after a playing seek and graph refresh', async context => {
	const { controller, engine } = await exactWarpCapture(context);
	try {
		controller.actions.transport.seek(4_800);
		await controller.actions.transport.playPause();
		assert.equal(engine.getState().state, 'playing');
		assert.equal(engine.getState().playbackMode, 'audio-warp-exact');
		assert.equal(engine.getState().playbackRate, 1);
		assert.equal(await controller.actions.transport.playAtSpeed(1), true,
			'explicit Play at Speed replaces ordinary unity playback');
		assert.equal(engine.getState().state, 'playing');

		controller.actions.transport.seek(36_000);
		await waitFor(() => engine.getState().playbackStartFrame === 36_000, 'rescheduled Warp seek');
		await controller.actions.audioWarp.addMarker({ outer: 48_000, source: 60_000 });
		await waitFor(() => engine.getState().playbackStartFrame !== 36_000, 'edited Warp graph handoff');
		assert.equal(engine.getState().state, 'playing');
		assert.equal(engine.getState().playbackRate, 1);
		await controller.actions.transport.playAtSpeed(1);
		assert.equal(engine.getState().state, 'paused', 'a second Play at Speed pauses the explicit unity run');

		await controller.actions.transport.playPause();
		assert.equal(engine.getState().state, 'playing');
		assert.equal(await controller.actions.transport.playAtSpeed(1), true,
			'ordinary Play after the pause starts a new unity run');
		await controller.actions.transport.playAtSpeed(1);
		assert.equal(engine.getState().state, 'paused');
	} finally { await controller.actions.transport.stop(); }
});

test('an exact Warp speed honors the confirmed recording start and keeps a bounded loop on its rate', async context => {
	const { controller, engine, clock, starts } = await exactWarpCapture(context);
	try {
		engine.setLoop({ enabled: true, startFrame: 12_000, endFrame: 36_000 });
		const confirmations: number[] = [];
		const scheduled = await engine.playAt(clock.currentTime, 3 * sampleRate, candidate => {
			const confirmed = candidate + 512 / sampleRate;
			confirmations.push(confirmed);
			return Promise.resolve(confirmed);
		}, 1.25);
		assert.equal(confirmations.length, 1);
		assert.equal(scheduled, confirmations[0]);
		assert.equal(engine.getState().playbackStartFrame, 12_000);
		assert.equal(engine.getState().playbackEndFrame, 36_000);
		await waitFor(() => starts[0]?.rate === 1.25, 'native rate on the confirmed Warp loop');
		assert.deepEqual(starts, [{ when: scheduled, offset: 0, duration: .5, bufferFrames: 24_000, rate: 1.25, loop: true }]);
	} finally { await controller.actions.transport.stop(); }
});

test('Record at Speed confirms exact Warp backing and commits the captured punch', async context => {
	const input = createMockStream([createMockTrack('audio', { channelCount: 1, latency: 0 })]);
	const pool = createRecordingCapturePool({ requestHardwareInput: async () => input });
	const created: RecordingControllerFactoryOptions[] = [];
	const confirmed: Array<Readonly<{ startFrame: number; stopFrame?: number }>> = [];
	const { controller, store, engine, clock, starts } = await exactWarpCapture(context, {
		recordingCapturePool: pool,
		recordingControllerFactory: async options => {
			created.push(options);
			let state = 'ready';
			const acknowledge = async (schedule: Readonly<{ startFrame: number; stopFrame?: number }>) => {
				confirmed.push(schedule);
				state = 'recording';
				options.onState(state);
				return { startFrame: schedule.startFrame };
			};
			return {
				get state() { return state; },
				start() { throw new Error('The backed take requires a confirmed start.'); },
				startConfirmed: acknowledge, rescheduleConfirmed: acknowledge,
				pause: () => false, resume: () => false, setMonitoring() {}, setInputGain() {},
				async stop() { if (state === 'recording') { state = 'stopped'; options.onState(state); } },
			};
		},
	});
	Object.defineProperties(clock, {
		createMediaStreamSource: { value: () => clock.createGain(), configurable: true },
		baseLatency: { value: 0, configurable: true },
		outputLatency: { value: 0, configurable: true },
	});
	const trackId = controller.actions.track.addMono({ name: 'Timed punch', armed: true });
	assert.ok(typeof trackId === 'string');
	await controller.actions.timeline.setExactSelection(4_800, 9_600, { trackIds: [trackId] });
	try {
		await controller.actions.recording.start({ trackId, transportRate: 2 });
		assert.equal(controller.getSnapshot().recording, true);
		assert.equal(engine.getState().playbackRate, 2);
		const schedule = confirmed.at(-1), recorder = created[0];
		assert.ok(schedule && schedule.stopFrame !== undefined && recorder);
		assert.equal(schedule.stopFrame - schedule.startFrame, 2_400);
		const playback = starts.find(({ when }) => Math.abs(when * sampleRate - schedule.startFrame) <= 1);
		assert.ok(playback, 'the backing source starts at the confirmed capture frame');
		await waitFor(() => playback.rate === 2, 'native rate on the confirmed backing source');
		const pcm = new Float32Array(2_400).fill(.25);
		await recorder.onChunk({ frameStart: schedule.startFrame, frames: pcm.length, channels: [pcm] });
		await controller.actions.recording.stop();
		const projectId = clipboardProject(controller.project).id;
		const project = clipboardProject(await store.loadProject(projectId));
		const recordedTrack: unknown = project.tracks.find(track => track.id === trackId);
		assert.ok(recordedTrack && typeof recordedTrack === 'object' && 'clipIds' in recordedTrack && Array.isArray(recordedTrack.clipIds));
		const clipIds: readonly unknown[] = recordedTrack.clipIds;
		const punch = project.clips.find(clip => clipIds.includes(clip.id));
		assert.ok(punch?.kind === 'audio');
		assert.equal(punch.timelineStartFrame, 4_800);
		assert.equal(punch.durationFrames, 4_800);
		assert.equal(punch.sourceDurationFrames, 2_400);
		assert.deepEqual((await store.readSourceChunk(punch.sourceId, 0))?.channels[0], pcm);
	} finally { await controller.actions.transport.stop(); }
});
