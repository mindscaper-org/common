/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { createSoundscaperProjectRuntimeSelection } from '../src/soundscaper/editor-project-runtime-selection.ts';
import type { createAudioDeviceSnapshot } from '../src/common/editor/controller/composition/internal/snapshot-model.ts';
import { EditorActionBar } from '../src/common/editor/ui/toolbar/AudioEditorTransportControls.jsx';
import { workspaceErrorMessage } from '../src/common/editor/ui/workspace/workspace-error-presentation.ts';
import { createAudioEditorController, createMockStream, createMockTrack, createProjectStore,
	createRecordingEngine, createFfmpegStub } from './helpers/audio-editor-recording-controller-harness.js';
import { installReactTestDom, reactProps, type ReactTestElement } from './helpers/react-test-dom.ts';

type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;

for (const host of ['browser', 'electron'] as const) test(`opening Audio setup with a selected display on ${host} leaves microphone access to the user's choice`, async context => {
	await withAudioSetup(context.name, { host, microphone: 'denied', selectDisplay: true }, async setup => {
		await setup.toggle();
		assert.equal(setup.hardwareRequests(), 0);
		assert.deepEqual(setup.failures, []);
		await setup.click(ENGLISH_COPY.recordingAllowInputs);
		assert.equal(setup.hardwareRequests(), 1);
		assert.match(setup.failures[0] ?? '', /Permission denied/u);
		await setup.click(ENGLISH_COPY.audioDeviceChooseDisplaySource);
		assert.equal(setup.displayOpen(), true);
		await setup.toggle();
		await setup.toggle();
		assert.equal(setup.hardwareRequests(), 1);
	});
});

test('Audio setup supports a display-only host and rechecks microphone capability when reopened', async context => {
	await withAudioSetup(context.name, { host: 'browser', microphone: 'missing' }, async setup => {
		await setup.toggle();
		assert.deepEqual(setup.failures, []);
		assert.equal(setup.button(ENGLISH_COPY.recordingAllowInputs), undefined);
		assert.equal(setup.inputDisabled('default'), true);
		await setup.selectInput('display');
		await setup.click(ENGLISH_COPY.audioDeviceChooseDisplaySource);
		assert.equal(setup.displayOpen(), true);
		await setup.toggle();
		await setup.enableMicrophone();
		await setup.toggle();
		assert.equal(setup.hardwareRequests(), 0, 'the selected display takes precedence over new microphone capability');
		await setup.selectInput('default');
		assert.equal(setup.hardwareRequests(), 1, 'selecting the microphone opens it');
		assert.deepEqual(setup.failures, []);
	});
});

test('Audio setup still requests access to the available default microphone', async context => {
	await withAudioSetup(context.name, { host: 'browser', microphone: 'available' }, async setup => {
		await setup.toggle();
		assert.equal(setup.hardwareRequests(), 1);
		assert.deepEqual(setup.failures, []);
	});
});

interface OptionsUnderTest {
	readonly host: 'browser' | 'electron';
	readonly microphone: 'missing' | 'denied' | 'available';
	readonly selectDisplay?: boolean;
}

interface AudioSetup {
	readonly toggle: () => Promise<void>;
	readonly button: (label: string) => ReactTestElement | undefined;
	readonly click: (label: string) => Promise<void>;
	readonly inputDisabled: (deviceId: string) => boolean;
	readonly selectInput: (deviceId: string) => Promise<void>;
	readonly enableMicrophone: () => Promise<void>;
	readonly hardwareRequests: () => number;
	readonly displayOpen: () => boolean;
	readonly failures: readonly string[];
}

async function withAudioSetup(name: string, options: OptionsUnderTest, verify: (setup: AudioSetup) => Promise<void>) {
	const dom = installReactTestDom();
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const previousAct = globals.IS_REACT_ACT_ENVIRONMENT;
	const previousReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
	globals.IS_REACT_ACT_ENVIRONMENT = true;
	Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
	let hardwareRequests = 0;
	const outcomes: Promise<unknown>[] = [];
	const failures: string[] = [];
	async function getUserMedia() {
		hardwareRequests += 1;
		if (options.microphone === 'denied') throw new DOMException('Permission denied.', 'NotAllowedError');
		return createMockStream([createMockTrack('audio', { channelCount: 1 })]);
	}
	const mediaDevices = {
		getUserMedia: options.microphone === 'missing' ? undefined : getUserMedia,
		async getDisplayMedia() {
			return createMockStream([createMockTrack('audio', { channelCount: 1 }), createMockTrack('video')]);
		},
		async enumerateDevices() { return []; },
	};
	const runtime = createSoundscaperProjectRuntimeSelection();
	const controller = createAudioEditorController(null, { headless: true, locale: 'en', projectRuntime: runtime,
		sessionController: runtime.createSessionController(), store: createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: name }),
		engine: createRecordingEngine() as unknown as Options['engine'], ffmpeg: createFfmpegStub() as unknown as Options['ffmpeg'],
		mediaDevices: mediaDevices as unknown as Options['mediaDevices'] });
	const devices = () => controller.getSnapshot().audioDevices as ReturnType<typeof createAudioDeviceSnapshot>;
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	const render = async () => await act(async () => root.render(<EditorActionBar
		copy={ENGLISH_COPY} snapshot={controller.getSnapshot()} controller={controller} showAup4={false}
		run={(operation: () => unknown) => {
			outcomes.push(Promise.resolve(operation()).catch(error => {
				failures.push(workspaceErrorMessage(error, ENGLISH_COPY));
			}));
		}}
		editBlocked={false} blocked={false} executeEdit={() => {}}
		onSaveAup4={() => {}} onExportAudio={() => {}} onToggleMixer={() => {}}
	/>));
	const interact = async (operation: () => void) => {
		await act(async () => operation());
		await Promise.all(outcomes.splice(0));
		await render();
	};
	const flyout = () => {
		const body = (globalThis as unknown as { document: { body: ReactTestElement } }).document.body;
		const content = body.querySelector('[data-audio-devices-flyout]');
		assert.ok(content, 'Audio setup is open');
		return content;
	};
	const button = (label: string) => [...flyout().querySelectorAll('button')].find(item => item.textContent === label);
	const input = () => {
		const select = [...flyout().querySelectorAll('select')].find(item => item.getAttribute('aria-label') === ENGLISH_COPY.audioInputDevice);
		assert.ok(select);
		return select;
	};
	try {
		await controller.ready;
		if (options.host === 'electron') await controller.actions.audioDevices.setHostInventory('electron', null);
		if (options.selectDisplay) await controller.actions.audioDevices.setPreferredInput('display');
		assert.equal(devices().inputAccess, false);
		await render();
		await verify({
			toggle: () => interact(() => {
				const trigger = dom.one('[data-action="audio-devices"]').querySelector('button');
				assert.ok(trigger);
				reactProps(trigger).onClick({ nativeEvent: { detail: 1 } });
			}),
			button,
			click: label => interact(() => {
				const target = button(label);
				assert.ok(target, `Audio setup includes ${label}`);
				reactProps(target).onClick();
			}),
			inputDisabled: deviceId => input().options.find(option => option.value === deviceId)?.hasAttribute('disabled') ?? false,
			selectInput: deviceId => interact(() => {
				const select = input();
				assert.ok(select.options.some(option => option.value === deviceId && !option.hasAttribute('disabled')));
				reactProps(select).onChange({ currentTarget: { value: deviceId } });
			}),
			enableMicrophone: async () => {
				mediaDevices.getUserMedia = getUserMedia;
				await controller.actions.audioDevices.refresh();
				assert.equal(devices().microphoneInputSupported, true);
				await render();
			},
			hardwareRequests: () => hardwareRequests,
			displayOpen: () => devices().displayCaptureOpen,
			failures,
		});
	} finally {
		await act(async () => root.unmount());
		await controller.dispose();
		if (previousReact) Object.defineProperty(globalThis, 'React', previousReact);
		else Reflect.deleteProperty(globalThis, 'React');
		globals.IS_REACT_ACT_ENVIRONMENT = previousAct;
		dom.restore();
	}
}
