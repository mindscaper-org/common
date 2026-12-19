/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSoundscaperProjectRuntimeSelection } from '../src/soundscaper/editor-project-runtime-selection.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { AUDIO_DEVICE_PREFERENCES_SETTING_KEY } from '../src/common/editor/controller/recording/recording-model.ts';
import { createSoundscaperAudioHostRuntime, isSoundscaperAudioHostController,
	type SoundscaperAudioHostController } from '../src/common/editor/ui/soundscaper-audio-host-runtime.ts';
import type { SoundscaperNativeServicesBridge } from '../src/common/editor/ui/soundscaper-native-services-bridge.ts';
import { createAudioEditorController, createMockStream, createMockTrack, createProjectStore,
	createRecordingEngine, createFfmpegStub } from './helpers/audio-editor-recording-controller-harness.js';
import { settle, waitFor } from './helpers/async-test-control.ts';

type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;

for (const [source, microphone] of [['display', 'missing'], ['display', 'denied'], ['default', 'available']] as const) {
	test(`Electron startup and refresh use ${source} when microphone capability is ${microphone}`, async context => {
		const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: context.name });
		await store.ready();
		await store.saveSetting(AUDIO_DEVICE_PREFERENCES_SETTING_KEY, { host: 'electron', inputDeviceId: source });
		let hardwareRequests = 0;
		let deviceInventories = 0;
		let displayRequests = 0;
		const mediaDevices = {
			...(microphone !== 'missing' ? { async getUserMedia() {
				hardwareRequests += 1;
				if (microphone === 'denied') throw new DOMException('Permission denied.', 'NotAllowedError');
				return createMockStream([createMockTrack('audio', { channelCount: 1 })]);
			} } : {}),
			async getDisplayMedia() {
				displayRequests += 1;
				return createMockStream([createMockTrack('audio', { channelCount: 1 }), createMockTrack('video')]);
			},
			async enumerateDevices() { deviceInventories += 1; return []; },
		};
		const runtime = createSoundscaperProjectRuntimeSelection();
		const engine = createRecordingEngine();
		const controller = createAudioEditorController(null, { headless: true, locale: 'en', projectRuntime: runtime,
			sessionController: runtime.createSessionController(), store,
			fileService: { ...createAudioEditorFileService({ bridge: null }), isDesktop: true },
			engine: engine as unknown as Options['engine'], ffmpeg: createFfmpegStub() as unknown as Options['ffmpeg'],
			mediaDevices: mediaDevices as unknown as Options['mediaDevices'] });
		try {
			await controller.ready;
			await waitFor(() => deviceInventories > 0, 'passive startup inventory');
			await settle();
			assert.ok(isSoundscaperAudioHostController(controller));
			const hostController: SoundscaperAudioHostController = controller;
			assert.equal(hostController.getSnapshot().audioDevices.preferredInputDeviceId, source);
			const startupHardwareRequests = hardwareRequests;
			const diagnostics = controller.getLocalDiagnosticsSnapshot();
			const audioHost = createSoundscaperAudioHostRuntime({ controller: hostController,
				bridge: { nativeAudioHelperAvailability: async () => ({ payload: { status: 'unavailable' }, backends: [] }),
					setNativeAudioHelperEnabled: async () => true } as unknown as SoundscaperNativeServicesBridge,
				engine: { getAudioContext: () => engine.getAudioContext() as unknown as Promise<AudioContext> } });
			try {
				await audioHost.refresh();
				assert.equal(audioHost.getSnapshot().error, '');
				assert.equal(diagnostics.recentErrors.length, 0);
				const expectedRequests = source === 'default' ? 1 : 0;
				assert.equal(startupHardwareRequests, expectedRequests);
				assert.equal(hardwareRequests, expectedRequests);
				if (source === 'display') {
					await controller.actions.audioDevices.configureDisplayInput();
					assert.equal(displayRequests, 1);
					assert.equal(hostController.getSnapshot().audioDevices.preferredInputDeviceId, source);
				}
				if (microphone === 'denied') {
					await assert.rejects(controller.actions.audioDevices.requestAccess(), /Permission denied/u);
					assert.equal(hardwareRequests, 1);
				}
				if (microphone === 'missing') {
					await assert.rejects(controller.actions.audioDevices.requestAccess(), /Hardware audio recording is not supported/u);
				}
			} finally { await audioHost.dispose(); }
		} finally { await controller.dispose(); }
	});
}
