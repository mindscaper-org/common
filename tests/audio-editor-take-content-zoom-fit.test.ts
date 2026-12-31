/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { COPY, createAudioEditorController, createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { createMemoryStore } from './helpers/audio-editor-memory-store-baseline.js';
import { createMemoryFfmpeg } from './helpers/audio-editor-controller-fixtures.js';
import { createSoundscaperProjectRuntimeSelection } from '../src/soundscaper/editor-project-runtime-selection.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createAudioEditorEngine } from '../src/common/editor/engine/runtime-class.ts';
import type { EngineAudioContext } from '../src/common/editor/engine/public-api.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { MockAudioContext } from './helpers/mock-audio-context.js';
import { waitFor } from './helpers/async-test-control.ts';
import { createTakeFitProject } from './helpers/take-fit-project.ts';

test('Fit project includes unflattened take content after ordinary clip material', async t => {
	type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;
	const projectRuntime = createSoundscaperProjectRuntimeSelection();
	const store = createMemoryStore();
	const project = createTakeFitProject();
	const controller = createAudioEditorController(null, { headless: true, projectRuntime,
		sessionController: projectRuntime.createSessionController(), locale: 'en', copy: COPY,
		store: store as unknown as Options['store'], engine: createMemoryEngine() as unknown as Options['engine'],
		ffmpeg: createMemoryFfmpeg() as unknown as Options['ffmpeg'] });
	t.after(async () => controller.dispose());
	await controller.ready;
	await store.saveProject(project);
	await controller.actions.project.open(project);
	controller.actions.timeline.setViewportWidth(960);
	assert.equal(controller.actions.timeline.zoomFit(960), 80, 'the complete 12-second editable content fits the viewport');
});

test('Skip to Selection End reaches an unpromoted take beyond the ordinary playback extent', async context => {
	const base = createTakeFitProject();
	const [group] = base.takeGroups;
	assert.ok(group);
	const later = 30 * base.sampleRate;
	const endSample = group.endSample + later;
	const project = createSoundscaperProject({ ...base, takeGroups: [{ ...group,
		startSample: group.startSample + later, endSample,
		takes: group.takes.map(take => ({ ...take, startSample: take.startSample + later, endSample: take.endSample + later })),
		compRegions: [],
	}] });
	const engine = createAudioEditorEngine({ audioContextFactory: () => new MockAudioContext() as unknown as EngineAudioContext });
	const { controller, store } = await controllerSession(context, { engine });
	for (const source of project.sources) {
		assert.equal(source.kind, 'audio');
		const writer = await store.beginSourceWrite(source.storageKey, source);
		for (let start = 0; start < source.frameCount; start += source.chunkFrames)
			await writer.write([new Float32Array(Math.min(source.chunkFrames, source.frameCount - start))]);
		await writer.commit();
	}
	await controller.actions.project.open(project);
	await waitFor(() => engine.getState().durationFrames === 48_000, 'guide audio in the real playback engine');
	assert.equal(await controller.actions.transport.jumpEnd(), 48_000);
	assert.equal(engine.getPositionFrames(), 48_000);
	controller.actions.timeline.selectAll();
	assert.equal(controller.project?.selection.endFrame, endSample);
	assert.equal(controller.actions.timeline.skipToSelectionEnd(), endSample);
	assert.equal(engine.getPositionFrames(), endSample);
});
