/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';

import { DesktopMainWindowClose } from '../desktop/main-window-recovery.ts';
import { createSelectionEffectExecutionService } from '../src/common/editor/controller/effects/internal/effect-execution-service.ts';
import { createNyquistHostService, type NyquistHostState } from '../src/common/editor/controller/effects/internal/nyquist/nyquist-host-service.ts';
import { EditorControllerLifetime, EditorProjectGeneration } from '../src/common/editor/controller/shared/lifecycle.ts';
import { useDesktopEditorBridge } from '../src/common/editor/ui/workspace/useDesktopEditorBridge.js';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { deferred, waitFor } from './helpers/async-test-control.ts';
import { installReactTestDom } from './helpers/react-test-dom.ts';

for (const phase of ['worker', 'source staging', 'source cleanup failure'] as const) test(`Stop and Quit settles the owned selection effect during ${phase}`, async () => {
	const lifetime = new EditorControllerLifetime();
	lifetime.markReady();
	const project = new EditorProjectGeneration();
	project.activate('recording');
	const entered = deferred<void>();
	const finishWork = deferred<void>();
	const finishCleanup = deferred<void>();
	const cleanupFailure = new Error('Temporary effect source cleanup failed');
	let cleaning = false;
	const state: NyquistHostState & Readonly<Record<string, unknown>> = {
		selectedTrackId: 'audio',
		nyquistAbort: null,
		audacityPreviewSource: null,
		audacityEffectProcessing: false,
		audacityEffectType: 'reverb',
		audacityEffectTouchedParams: new Map<string, Set<string>>(),
		lastAudacityEffect: null,
	};
	let writes = 0;
	let workerCancellations = 0;
	const nothing = () => undefined;
	const unused = () => assert.fail('Nyquist cancellation has no audio rendering or project mutation');
	const nyquist = createNyquistHostService({
		state, copy: ENGLISH_COPY, locale: 'en', getProject: unused,
		captureProject: () => project.capture(), assertProject: token => project.assertCurrent(token),
		activeSelection: () => null, projectSampleRate: () => 48_000, getPositionFrames: () => 0,
		getAudioContext: unused, getPlaybackDestination: unused, pauseTransport: unused,
		assertAudioOutput: unused, bufferFromChannels: unused, cancelAudacityEffectPreview: () => false,
		createId: unused, commit: unused, setStatus: nothing, publishDocumentSnapshot: nothing,
	});
	const effects = createSelectionEffectExecutionService({
		lifetime, state, captureProject: () => project.capture(),
		assertProject: (token: Parameters<typeof project.assertCurrent>[0]) => project.assertCurrent(token),
		AUDACITY_EFFECT_PEAK_MEMORY_LIMIT_BYTES: 1_000_000,
		AUDIO_SELECTION_EFFECT_DEFINITIONS: { reverb: {} },
		activeSelection: () => null, editingBlocked: () => state.audacityEffectProcessing,
		audacityEffectTargets: () => [{ track: { id: 'audio' }, startFrame: 0, endFrame: 4, durationFrames: 4, channelCount: 1, hasAudio: true }],
		audacitySpectralEffectContext: () => null, audacityEffectSelectionDetails: () => ({}),
		currentAudacityEffectParams: () => ({}), normalizeAudioSelectionEffectParams: (_type: string, params: unknown) => params,
		estimateAudioSelectionEffectOutputFrames: (_type: string, frames: number) => frames,
		estimateAudioSelectionEffectPeakBytes: () => 16,
		projectSampleRate: () => 48_000, projectDurationFrames: () => 4, getProject: () => ({ id: 'recording' }),
		copy: { audacityProcessing: 'Processing', audacityApplied: 'Applied' },
		preflightStorage: async () => undefined, publishDocumentSnapshot: nothing, setStatus: nothing,
		resolveInteractiveAudacityParams: (_type: string, params: unknown) => params,
		renderDryTrackRange: async () => [new Float32Array([.1, -.1, .2, -.2])],
		runSelectionEffectWorker: async () => {
			if (phase === 'worker') { entered.resolve(); await finishWork.promise; }
			return { channels: [new Float32Array(4).fill(.5)] };
		},
		cancelSelectionWorkers: () => { workerCancellations++; },
		persistAudacityEffectResults: async (_results: unknown, _type: string, options: { assertCurrent(): void }) => {
			entered.resolve();
			await finishWork.promise;
			try {
				options.assertCurrent();
				writes++;
			} catch (error) {
				cleaning = true;
				await finishCleanup.promise;
				if (phase === 'source cleanup failure') throw cleanupFailure;
				throw error;
			}
		},
	});

	const dom = installReactTestDom();
	const actGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const previousAct = actGlobal.IS_REACT_ACT_ENVIRONMENT;
	const previousConfirm = Object.getOwnPropertyDescriptor(globalThis, 'confirm');
	actGlobal.IS_REACT_ACT_ENVIRONMENT = true;
	let confirm = false;
	const prompts: string[] = [];
	Object.defineProperty(globalThis, 'confirm', { configurable: true, value: (message: string) => { prompts.push(message); return confirm; } });
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	const nativeClose = new DesktopMainWindowClose();
	type Request = Readonly<{ requestId: string; reason: 'quit' | 'window-close' }>;
	type Response = Readonly<{ requestId: string; allow: boolean }>;
	let close: (request: Request) => void = () => assert.fail('Renderer has not subscribed');
	let response = deferred<Response>();
	const errors: unknown[] = [];
	const preparations: string[] = [];
	let analysisProcessing = false;
	const controller = {
		ready: Promise.resolve(),
		getSnapshot: () => ({ processingEffect: state.audacityEffectProcessing, analysisProcessing }),
		actions: {
			effects: { cancelSelectionForClose: effects.cancelSelectionEffectForClose },
			export: { cancel: nothing }, recording: { stop: nothing, cancelScheduled: nothing },
			sampleEdit: { cancel: nothing }, nyquist: { cancel: nyquist.cancelNyquistEvaluation }, transport: { stop: nothing },
			project: {
				prepareClose() { preparations.push('prepare'); return true; },
				flush() { preparations.push('flush'); },
			},
		},
	};
	const fileService = {
		isDesktop: true,
		onOpenProject: () => nothing, onMenuCommand: () => nothing, onWindowStateChanged: () => nothing,
		onCloseRequested: (listener: (request: Request) => void) => { close = listener; return nothing; },
		respondToClose: (value: Response) => { response.resolve(value); },
		signalReady: nothing,
	};
	function Renderer() {
		useDesktopEditorBridge({
			controller, fileService, snapshot: { readOnly: false }, copy: ENGLISH_COPY,
			desktopEnvironment: null, isFullscreen: false, onError: (error: unknown) => { errors.push(error); },
			openDesktopFiles: nothing, openDesktopProjectDescriptor: nothing, openSurface: nothing,
			run: nothing, setIsFullscreen: nothing, toggleFullscreen: nothing,
		});
		return null;
	}
	async function requestQuit(allow: boolean) {
		response = deferred<Response>();
		nativeClose.beginQuit();
		let id = '';
		await act(async () => nativeClose.intercept({ preventDefault: nothing }, true, request => {
			id = request.requestId;
			close(request);
		}));
		const receipt = await response.promise;
		assert.deepEqual(receipt, { requestId: id, allow });
		assert.equal(nativeClose.respond(receipt), allow ? 'quit' : null);
	}

	try {
		await act(async () => root.render(createElement(Renderer)));
		const applying = effects.applySelectedAudacityEffect().then(() => null, (error: unknown) => error);
		await entered.promise;
		await requestQuit(false);
		assert.deepEqual(prompts, ['Soundscaper is still recording or processing. Stop the active work and quit?']);
		assert.equal(state.audacityEffectProcessing, true);
		assert.deepEqual(preparations, []);

		confirm = true;
		const allow = phase !== 'source cleanup failure';
		const quitting = requestQuit(allow);
		await waitFor(() => workerCancellations === 1, 'selection effect cancellation');
		assert.equal(state.audacityEffectProcessing, false);
		assert.equal(workerCancellations, 1);
		assert.deepEqual(preparations, [], 'quit still waits for the canceled effect to settle');
		finishWork.resolve();
		if (phase !== 'worker') {
			await waitFor(() => cleaning, 'staged source cleanup');
			assert.deepEqual(preparations, [], 'quit keeps the renderer alive during cleanup');
			finishCleanup.resolve();
		}
		await quitting;
		const cancelled = await applying;
		const expectedPreparations = allow ? ['prepare', 'flush'] : [];
		const expectedErrors = allow ? [] : [cleanupFailure];
		assert.deepEqual(preparations, expectedPreparations);
		if (allow) assert.ok(cancelled instanceof Error && cancelled.name === 'AbortError');
		else assert.equal(cancelled, cleanupFailure);
		assert.equal(writes, 0);

		nativeClose.resetForWindow();
		analysisProcessing = true;
		await requestQuit(false);
		analysisProcessing = false;
		state.audacityEffectProcessing = true;
		await requestQuit(false);
		assert.equal(state.audacityEffectProcessing, true, 'another effect owner still controls its work');
		assert.deepEqual(preparations, expectedPreparations);
		assert.deepEqual(errors, expectedErrors);
	} finally {
		finishWork.resolve();
		finishCleanup.resolve();
		await act(async () => root.unmount());
		actGlobal.IS_REACT_ACT_ENVIRONMENT = previousAct;
		if (previousConfirm) Object.defineProperty(globalThis, 'confirm', previousConfirm);
		else Reflect.deleteProperty(globalThis, 'confirm');
		dom.restore();
		lifetime.beginDisposal();
		lifetime.finishDisposal();
	}
});
