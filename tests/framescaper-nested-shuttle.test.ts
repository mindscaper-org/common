/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createAudioEditorController } from '../src/common/editor/app.js';
import { sequenceFrameBoundarySample } from '../src/common/editor/sequence-frame-navigation.ts';
import { createVideoSource } from '../src/common/editor/project-media-factory.ts';
import { createFramescaperProject } from '../src/framescaper/editor-project.ts';
import { createFramescaperEditorProjectEnvironment } from '../src/framescaper/editor-project-environment.ts';
import { FRAMESCAPER_PROJECT_RUNTIME_PROFILE as PROFILE } from '../src/framescaper/editor-project-runtime-profile.ts';
import { createFramescaperScapeNativeRuntime } from '../src/framescaper/editor-scape-native.ts';
import { COPY, createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { createMemoryFfmpeg } from './helpers/audio-editor-controller-fixtures.js';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';

type ControllerOptions = NonNullable<Parameters<typeof createAudioEditorController>[1]>;

const rate = { num: 30_000, den: 1001 };
const body = new Blob([Uint8Array.of(1, 2, 3)], { type: 'video/mp4' });

function nestedProject(hidden: boolean, start: number) {
	return createFramescaperProject(PROFILE, {
		id: 'one-nested-picture', primarySequenceId: 'main', title: 'Nested picture',
		sources: [createVideoSource({
			id: 'camera', name: 'Camera', storageKey: 'camera', mimeType: 'video/mp4',
			contentSha256: createHash('sha256').update(Uint8Array.of(1, 2, 3)).digest('hex'),
			sampleFrameCount: 9610, sourceFrameCount: 6, frameRate: rate, width: 16, height: 16,
		})],
		clips: [{ id: 'clip', kind: 'video', sourceId: 'camera', title: 'Camera', sequenceId: 'child',
			sequenceStartFrame: 0, sequenceFrameCount: 6, sourceInFrame: 0, sourceFrameCount: 6 }],
		tracks: [{ id: 'picture', name: 'Picture', type: 'video', clipIds: ['clip'], hidden }],
		sequences: [{ id: 'main', rate, trackIds: [] }, { id: 'child', rate, trackIds: ['picture'] }],
		subsequences: [{ id: 'child-occurrence', sequenceId: 'main', sourceSequenceId: 'child',
			sequenceStartFrame: start, sequenceFrameCount: 6, sourceInFrame: 0, sourceFrameCount: 6 }],
	});
}

for (const { hidden, start, scenario } of [
	{ hidden: false, start: 2, scenario: 'inside the initial timeline extent' },
	{ hidden: true, start: 2, scenario: 'on a hidden child track' },
	{ hidden: false, start: 1000, scenario: 'beyond the initial timeline extent' },
]) {
	test('programme shuttle uses nested playback geometry ' + scenario, async (context) => {
		const environment = await createFramescaperEditorProjectEnvironment({
			storeOptions: { indexedDB: createInstrumentedIndexedDB() as unknown as IDBFactory, preferOpfs: false },
		});
		const archive = createFramescaperScapeNativeRuntime(PROFILE);
		const engine = createMemoryEngine();
		const shuttleTimers = new Map<number, () => void>();
		let clock = 0;
		let nextTimer = 0;
		const controller = createAudioEditorController(null, {
			headless: true, productId: 'framescaper', copy: COPY, locale: 'en', store: environment.controllerStore,
			projectRuntime: environment.runtime, sessionController: environment.runtime.createSessionController(),
			acquireProjectLock: environment.runtime.acquireProjectLock, playbackProjectService: environment.playback,
			scapeProjectRuntime: archive, engine: engine as unknown as ControllerOptions['engine'],
			ffmpeg: createMemoryFfmpeg() as unknown as ControllerOptions['ffmpeg'],
			monotonicNow: () => clock,
			setInterval(callback, delay) {
				const id = ++nextTimer;
				if (delay === 25) shuttleTimers.set(id, callback);
				return id;
			},
			clearInterval: (id) => { shuttleTimers.delete(id); },
		});
		context.after(async () => { try { await controller.dispose(); } finally { await environment.close(); } });
		await controller.ready;
		await environment.store.writeMediaAsset('camera', body, { mimeType: 'video/mp4' });
		const exported = await archive.exportScapeProject(nestedProject(hidden, start), environment.store);
		assert.ok(exported.blob instanceof Blob);
		await controller.actions.project.openScapeFile(new File([exported.blob], 'Nested.fscape'), () => 'copy');
		assert.equal(controller.getSnapshot().readOnly, false);
		const navigation = controller.actions.video.navigation;
		const at = (frame: number) => sequenceFrameBoundarySample(frame, rate, 48_000);
		assert.equal(navigation.view()?.programEndFrame, hidden ? 0 : at(start + 6));
		const forward = navigation.shuttleForward();
		assert.equal(forward?.rate, hidden ? 0 : 1);
		if (hidden) return;
		await new Promise<void>(resolve => { setImmediate(resolve); });
		const tick = shuttleTimers.values().next().value;
		assert.ok(tick);
		clock = (start + 3.1) * 1001 / 30;
		tick();
		assert.equal(engine.getPositionFrames(), at(start + 3));
		clock = (start + 7) * 1001 / 30;
		tick();
		assert.equal(navigation.view()?.rate, 0);
		assert.equal(engine.getPositionFrames(), at(start + 6));
	});
}
