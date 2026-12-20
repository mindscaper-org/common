/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createTakeCycleRoutedCaptureService, type TakeCycleRoutedCaptureRuntime } from '../src/common/editor/controller/recording/internal/take-cycle/take-cycle-routed-capture-service.ts';
import type { TakeCycleLiveCaptureSession } from '../src/common/editor/controller/recording/internal/take-cycle/take-cycle-live-capture-session.ts';
import type { TakeCycleCapturePcmSpan } from '../src/common/editor/controller/recording/internal/take-cycle/take-cycle-capture-spool.ts';
import type { RecordingControllerFactoryOptions } from '../src/common/editor/controller/recording/recording-transaction-types.ts';
import { createEndingRecordingStream } from './fixtures/recording-capture-fixture.ts';
import { deferred, waitFor } from './helpers/async-test-control.ts';

const firstPcm = [0.25, 0.5, 0.75, 1];
const secondPcm = [-0.25, -0.5, -0.75, -1];
const followingPcm = [0.125, -0.25, 0.5, -1];

for (const end of ['user Stop', 'last input loss', 'shared context loss', 'project switch'] as const) {
	test(`Take Cycle keeps the live input after another device ends and settles exact ownership at ${end}`, async () => {
		const fixture = await captureFixture();
		const { service, push, endInput, closeContext, switchProject, finishDeviceStop, stops, notices, errors, spans, discards } = fixture;
		try {
			await push('first', 0, firstPcm);
			await push('second', 0, secondPcm);
			endInput('first');
			await waitFor(() => stops.length > 0, 'the lost device to start stopping');
			assert.equal(service.active, true);
			assert.deepEqual(stops, ['first']);
			assert.equal(fixture.pauseCalls(), 0);
			assert.deepEqual(notices, ['recordingTakeCycleInputStopped']);
			assert.deepEqual(errors, []);
			await push('second', 4, followingPcm);

			if (end === 'last input loss') endInput('second');
			if (end === 'shared context loss') closeContext();
			if (end === 'project switch') switchProject();
			const stopping = service.stop();
			finishDeviceStop.resolve();
			if (end === 'project switch') {
				await assert.rejects(stopping, { name: 'AbortError' });
				assert.deepEqual(discards.sort(), ['first', 'second']);
				assert.equal(fixture.finalized(), 0);
			} else {
				const result = await stopping;
				assert.deepEqual(result.lanes.map(lane => lane.status), ['committed', 'committed']);
				assert.deepEqual(spans.get('first')?.flatMap(span => [...span.channels[0]!]), firstPcm);
				assert.deepEqual(spans.get('second')?.flatMap(span => [...span.channels[0]!]), [...secondPcm, ...followingPcm]);
				assert.deepEqual(spans.get('second')?.map(span => [span.startSample, span.endSample]), [[100, 104], [104, 108]]);
				assert.equal(fixture.finalized(), 1);
				if (end === 'user Stop') assert.deepEqual(errors, []);
				else {
					await waitFor(() => fixture.outerStops() > 0, 'the owning recording session to stop');
					assert.equal(fixture.outerStops(), 1);
					assert.equal(errors.length, 1);
				}
			}
			assert.deepEqual(stops.sort(), ['first', 'second']);
			assert.equal(service.active, false);
		} finally {
			finishDeviceStop.resolve();
			if (service.active) await service.stop();
		}
	});
}

async function captureFixture() {
	const devices = new Map([['first', createEndingRecordingStream()], ['second', createEndingRecordingStream()]]);
	const trackIds = ['first', 'second'];
	const project = {
		id: 'take-cycle-project', sampleRate: 48_000,
		tracks: trackIds.map(id => ({ id, type: 'audio', armed: true })),
		sequences: [{ id: 'main-sequence', trackIds }], primarySequenceId: 'main-sequence',
		loop: { enabled: true, startFrame: 100, endFrame: 104 }, takeGroups: [],
	};
	const recorders = new Map<string, RecordingControllerFactoryOptions>();
	const stops: string[] = [];
	const seals: string[] = [];
	const spans = new Map<string, TakeCycleCapturePcmSpan[]>();
	const errors: unknown[] = [];
	const notices: string[] = [];
	const discards: string[] = [];
	let activeProject = project.id;
	let outerStops = 0;
	let pauses = 0;
	let finalizations = 0;
	const finishDeviceStop = deferred<void>();
	const contextEvents = new EventTarget();
	let contextState = 'running';
	const session: TakeCycleLiveCaptureSession = {
		projectId: project.id, publicationGeneration: 17, pendingLaneCount: 0,
		async beginLane(lane) {
			const audio: TakeCycleCapturePcmSpan[] = [];
			spans.set(lane.trackId, audio);
			return {
				draftId: `draft-${lane.trackId}`, spoolToken: `spool-${lane.trackId}`,
				envelopeId: `envelope-${lane.trackId}`, laneId: lane.trackId,
				get frameCount() { return audio.reduce((total, span) => total + span.endSample - span.startSample, 0); },
				async append(span) { audio.push({ ...span, channels: span.channels.map(channel => channel.slice()) }); },
				async seal() { seals.push(lane.trackId); return { lane: { laneId: lane.trackId } } as never; },
				async discard() { discards.push(lane.trackId); },
			};
		},
		async finalize() {
			finalizations += 1;
			return { kind: 'take-cycle-finalization', generation: 17, lanes: seals.map(trackId => ({
				groupId: `group-${trackId}`, laneId: trackId,
				status: 'committed', committedPasses: [], error: null,
			})) };
		},
	};
	const runtime: TakeCycleRoutedCaptureRuntime = {
		orchestrator: { beginLiveSession: async () => session },
		capturePool: {
			acquireHardware: async deviceId => devices.get(deviceId)?.stream ?? assert.fail('Unexpected device'),
			acquireDisplay: async () => assert.fail('Unexpected display capture'),
		},
		engine: {
			getAudioContext: async () => ({
				sampleRate: 48_000, currentTime: 1, get state() { return contextState; }, resume: async () => {},
				addEventListener: contextEvents.addEventListener.bind(contextEvents),
				removeEventListener: contextEvents.removeEventListener.bind(contextEvents),
			}),
			setLoop() {}, seek() {}, playAt: async () => {}, pause() { pauses += 1; },
		},
		getProject: () => ({ ...project, id: activeProject }),
		getRoutes: () => Object.fromEntries(trackIds.map(deviceId => [deviceId, {
			kind: 'device' as const, deviceId, channelStart: 0, channelCount: 1,
		}])),
		activeSelection: () => null, soundActivationEnabled: () => false,
		recordingRouteSourceKey: route => route.kind === 'device' ? `device:${route.deviceId}` : 'display',
		streamAudioChannelCount: () => 1,
		recordingStreamIsLive: stream => stream.getAudioTracks()[0]?.readyState === 'live',
		createRecorder: async options => {
			const match = [...devices].find(([, device]) => options.stream === device.stream);
			assert.ok(match);
			const [deviceId] = match;
			recorders.set(deviceId, options);
			return {
				start() {}, pause: () => false, resume: () => false,
				async stop() {
					stops.push(deviceId);
					if (deviceId === 'first') await finishDeviceStop.promise;
				},
				dispose() {}, setMonitoring() {}, setInputGain() {},
			};
		},
		createGroupId: trackId => `group-${trackId}`, createRecordingName: trackId => trackId,
		sourceChunkFrames: 4, preflightStorage: async () => {}, beginPlaybackCachePreparation: async () => {},
		handleError: error => { errors.push(error); }, stopRecording: () => { outerStops += 1; },
		setStatus: (_text, state, message) => { if (state === 'info' && message) notices.push(message.key); },
	};
	const service = createTakeCycleRoutedCaptureService(runtime);
	const push = async (deviceId: string, start: number, samples: number[]) => {
		const options = recorders.get(deviceId);
		assert.ok(options);
		await options.onChunk({ frameStart: start, frames: samples.length, channels: [Float32Array.from(samples)] });
	};
	await service.start({ kind: 'take-cycle-routed-capture' }, {
		generation: 1, projectId: project.id,
		assertCurrent() { if (activeProject !== project.id) throw new DOMException('The project changed', 'AbortError'); },
	});
	return {
		service, push, stops, notices, errors, spans, discards, finishDeviceStop,
		pauseCalls: () => pauses, finalized: () => finalizations, outerStops: () => outerStops,
		endInput: (id: string) => devices.get(id)!.end(),
		closeContext() { contextState = 'closed'; contextEvents.dispatchEvent(new Event('statechange')); },
		switchProject() { activeProject = 'replacement-project'; },
	};
}
