/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createSoundscaperProjectRuntimeSelection } from '../src/soundscaper/editor-project-runtime-selection.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createMemoryFfmpeg } from './helpers/audio-editor-controller-fixtures.js';
import { exportScapeProject } from '../src/common/editor/scape-project.js';
import { COPY, createAudioEditorController, createMemoryEngine, createProjectStore } from './helpers/audio-editor-controller-harness.js';
import { assertAudioProjectArchivePcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { peakCacheKey, waveformPeaksHaveRms } from '../src/common/editor/controller/source/waveform-analysis.ts';

type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;
test('File Open keeps verified PCM and computes waveform peaks when the worker cannot load', { timeout: 10_000 }, async context => {
	const source = createAudioSource({ id: 'source', name: 'Healthy recording', sampleRate: 48_000, frameCount: 24_000, channelCount: 1 });
	const clip = createAudioClip({ id: 'clip', sourceId: source.id, timelineStartFrame: 0, durationFrames: 24_000, sourceStartFrame: 0, sourceDurationFrames: 24_000 });
	const project = createSoundscaperProject({ id: context.name, title: 'Healthy recording', sources: [source], clips: [clip],
		tracks: [createAudioTrack({ id: 'voice', name: 'Voice', clipIds: ['clip'] })] });
	const rawStore = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: context.name });
	const writer = await rawStore.beginSourceWrite(source.storageKey, source);
	await writer.write([new Float32Array(24_000).fill(.25)]); await writer.commit();
	const archive = await exportScapeProject(project, rawStore); assert.ok(archive.blob instanceof Blob);
	let attempts = 0;
	let terminated = 0;
	class UnavailablePeaksWorker {
		onerror: ((event: { message: string }) => void) | null = null;
		constructor(url: URL) {
			assert.ok(url.pathname.endsWith('/peaks-worker.js'));
			attempts++;
		}
		postMessage(data: { type: string }): void {
			assert.equal(data.type, 'start');
			queueMicrotask(() => this.onerror?.({ message: 'Waveform worker could not load' }));
		}
		terminate(): void { terminated++; }
	}
	const globalWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
	Object.defineProperty(globalThis, 'Worker', { configurable: true, value: UnavailablePeaksWorker });
	context.after(() => {
		if (globalWorker) Object.defineProperty(globalThis, 'Worker', globalWorker);
		else Reflect.deleteProperty(globalThis, 'Worker');
	});
	const store = rawStore;
	const runtime = createSoundscaperProjectRuntimeSelection();
	const controller = createAudioEditorController(null, { headless: true, locale: 'en', copy: COPY, store,
		projectRuntime: runtime, sessionController: runtime.createSessionController(), scapeProjectRuntime: createSoundscaperScapeNativeRuntime(),
		engineFactory: () => { throw new Error('PCM custody must use the stored recording, not a rendered substitute.'); },
		engine: createMemoryEngine() as unknown as Options['engine'], ffmpeg: createMemoryFfmpeg() as unknown as Options['ffmpeg'] });
	context.after(async () => { await controller.dispose(); }); await controller.ready;
	await controller.actions.project.openScapeFile(new File([archive.blob], 'Healthy.sscape'), () => 'copy');
	assert.equal(controller.getSnapshot().readOnly, false);
	const loaded = controller.project; assert.ok(loaded); assert.equal(loaded.clips.length, 1);
	const loadedSource = loaded.sources[0]; assert.ok(loadedSource);
	const channels: Float32Array[] = [];
	for await (const chunk of rawStore.readSourceChunks(String(loadedSource.storageKey))) channels.push(chunk.channels[0]!);
	assert.equal(channels[0]?.[0], .25, 'the original recording is still physically readable');
	assert.equal(attempts, 1, 'the selected recording exercised the unavailable worker');
	assert.equal(terminated, 1);
	assert.deepEqual(controller.getSnapshot().missingSourceIds, [], 'worker failure must not report missing recording bytes');
	assert.ok(waveformPeaksHaveRms(await store.loadAnalysis(peakCacheKey(loadedSource.id)), loadedSource));
	const saved = await controller.actions.project.saveScape({ saveCopy: true, useFileSystemAccess: false });
	assert.ok(saved && !('cancelled' in saved), 'a healthy project can still be saved');
	await controller.actions.project.flush();
	await assertAudioProjectArchivePcm(context, store, controller.project, (_name, channels) => {
		assert.equal(channels.length, 1); assert.equal(channels[0]?.length, 24_000);
		for (const sample of channels[0]!) assert.equal(sample, .25, 'every original sample survives waveform recovery and fresh Scape reopening');
	});
});
