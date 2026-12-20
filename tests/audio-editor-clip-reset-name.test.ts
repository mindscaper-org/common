/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import ClipPropertiesBody from '../src/common/editor/ui/inspector/ClipPropertiesBody.jsx';
import ClipPropertiesPanel from '../src/common/editor/ui/inspector/ClipPropertiesPanel.tsx';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { createSoundscaperProjectRuntimeSelection } from '../src/soundscaper/editor-project-runtime-selection.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { createMemoryFfmpeg } from './helpers/audio-editor-controller-fixtures.js';
import { COPY, createAudioEditorController, createMemoryEngine, createProjectStore } from './helpers/audio-editor-controller-harness.js';
import { installReactTestDom, reactProps } from './helpers/react-test-dom.ts';

test('clearing a clip name in either Properties surface or the spreadsheet restores its source name in one Undo', async context => {
	type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;
	const runtime = createSoundscaperProjectRuntimeSelection();
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: context.name });
	const controller = createAudioEditorController(null, { headless: true, locale: 'en', copy: COPY, store,
		projectRuntime: runtime, sessionController: runtime.createSessionController(), scapeProjectRuntime: createSoundscaperScapeNativeRuntime(),
		engine: createMemoryEngine() as unknown as Options['engine'], ffmpeg: createMemoryFfmpeg() as unknown as Options['ffmpeg'] });
	context.after(async () => { await act(async () => { await controller.dispose(); }); });
	await controller.ready;
	await controller.actions.generators.generate('tone', { amplitude: .2, channelCount: 1, durationSeconds: .1, frequency: 440 });
	const clip = controller.project?.clips[0];
	assert.ok(clip);
	controller.actions.timeline.selectClip(clip.id);
	controller.actions.clip.update(clip.id, { title: 'Editorial title' });
	const project = controller.project;
	assert.ok(project);
	assert.equal(project.clips[0]?.title, 'Editorial title');
	const source = project.sources.find(item => item.id === clip.sourceId);
	assert.ok(source?.name);

	const dom = installReactTestDom();
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const oldAct = globals.IS_REACT_ACT_ENVIRONMENT;
	const oldReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
	globals.IS_REACT_ACT_ENVIRONMENT = true;
	Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
	const root = createRoot(dom.container as unknown as Element);
	context.after(async () => {
		await act(async () => { root.unmount(); });
		globals.IS_REACT_ACT_ENVIRONMENT = oldAct;
		if (oldReact) Object.defineProperty(globalThis, 'React', oldReact); else Reflect.deleteProperty(globalThis, 'React');
		dom.restore();
	});
	const errors: unknown[] = [];
	const mount = async () => {
		await act(async () => { root.render(React.createElement(ClipPropertiesBody, { controller, copy: COPY,
			snapshot: controller.getSnapshot(), clipId: clip.id, onError: (failure: unknown) => { errors.push(failure); } })); });
		const field = dom.one('[data-clip-field="name"]').querySelector('input');
		assert.ok(field);
		return field;
	};
	const clearName = async (input: Parameters<typeof reactProps>[0]): Promise<void> => {
		await act(async () => { reactProps(input).onChange({ target: { value: '' } }); });
		await act(async () => { reactProps(input).onBlur(); });
	};
	const assertSourceTitle = () => {
		assert.deepEqual(controller.project?.clips[0], { ...project.clips[0], title: source.name });
		assert.deepEqual(controller.project?.sources, project.sources);
	};
	const name = await mount();
	assert.equal(name.value, 'Editorial title');
	await act(async () => {
		assert.throws(() => controller.actions.clip.update(clip.id, { title: '' }), /title must be a non-empty string/u);
	});
	await clearName(name);
	assert.deepEqual(errors, []);
	assertSourceTitle();
	const resetName = await mount();
	assert.equal(resetName.value, source.name);
	const resetProject = controller.project;
	await clearName(resetName);
	assert.equal(resetName.value, source.name);
	assert.equal(controller.project, resetProject);
	await act(async () => { await controller.actions.edit.undo(); });
	assert.equal(controller.project?.clips[0]?.title, 'Editorial title');
	await act(async () => root.render(React.createElement(ClipPropertiesPanel, {
		controller, snapshot: { project, selectedClipId: clip.id }, copy: ENGLISH_COPY,
	})));
	const panelName = dom.one('[data-clip-properties-field="name"]').querySelector('input');
	assert.ok(panelName);
	await clearName(panelName);
	assertSourceTitle();
	await act(async () => { await controller.actions.edit.undo(); });
	assert.equal(controller.project?.clips[0]?.title, 'Editorial title');

	await act(async () => {
		await controller.actions.clip.editSpreadsheet(project.id, [{ clipId: clip.id, column: 'name', value: '  ' }]);
	});
	assertSourceTitle();
	await act(async () => { await controller.actions.edit.undo(); });
	assert.equal(controller.project?.clips[0]?.title, 'Editorial title');
});
