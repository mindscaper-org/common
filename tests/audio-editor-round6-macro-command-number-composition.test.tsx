/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import MacroCommandParameterEditor from '../src/common/editor/ui/inspector/MacroCommandParameterEditor.tsx';
import { createMacroCommandStep, type MacroCommandStep } from '../src/common/editor/macro-command-steps.ts';
import { AUDACITY_41_NATIVE_STEP } from '../src/common/editor/audacity-41-macro-step.ts';
import { EFFECT_MACRO_LIBRARY_SETTING_KEY } from '../src/common/editor/controller/effects/effect-macro-library-service.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import AudioEditorMacroManagerDialog from '../src/common/editor/ui/inspector/AudioEditorMacroManagerDialog.jsx';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { installReactTestDom, reactProps } from './helpers/react-test-dom.ts';

for (const key of ['Enter', 'Escape']) {
	test(`a macro command numeric draft releases native composing ${key}`, async () => {
		const dom = installReactTestDom();
		const actGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
		const previousAct = actGlobal.IS_REACT_ACT_ENVIRONMENT;
		actGlobal.IS_REACT_ACT_ENVIRONMENT = true;
		const root = createRoot(dom.container as unknown as Element);
		let step = createMacroCommandStep('SelectTime', { params: { start: 0.1, end: 0.5 } });
		const writes: MacroCommandStep[] = [];
		const render = () => root.render(<MacroCommandParameterEditor step={step} nativeStepLabel="Audacity step (JSON)" onChange={next => {
			step = next; writes.push(next); render();
		}} />);
		try {
			await act(async () => { render(); });
			const input = dom.container.querySelectorAll('input')[0];
			assert.ok(input);
			await act(async () => { reactProps(input).onChange({ currentTarget: { value: '0.3' } }); });
			let prevented = false; let stopped = false;
			await act(async () => { reactProps(input).onKeyDown({ key, nativeEvent: { isComposing: true },
				currentTarget: { blur() { reactProps(input).onBlur(); } },
				preventDefault() { prevented = true; }, stopPropagation() { stopped = true; },
			}); });
			assert.equal(writes.length, 0, 'unfinished input-method text cannot replace the saved macro parameter');
			assert.equal(input.value, '0.3');
			assert.equal(prevented || stopped, false);
			await act(async () => { reactProps(input).onChange({ currentTarget: { value: '0.4' } }); });
			await act(async () => { reactProps(input).onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false },
				currentTarget: { blur() { reactProps(input).onBlur(); } },
				preventDefault() { prevented = true; }, stopPropagation() { stopped = true; },
			}); });
			assert.equal(writes.length, 1);
			assert.deepEqual(step.params, { start: 0.4, end: 0.5 });
		} finally {
			await act(async () => { root.unmount(); });
			dom.restore(); actGlobal.IS_REACT_ACT_ENVIRONMENT = previousAct;
		}
	});
}

test('returning to the saved Audacity macro step clears its alert without writing another edit', async context => {
	const { controller, store } = await controllerSession(context);
	const library = controller.actions.macros.library;
	const savedData = { custom: 'importexport/export/audio', data: { format: 'wav' } };
	const step = createMacroCommandStep(AUDACITY_41_NATIVE_STEP, { id: 'export', params: { step: savedData } });
	const original = library.save({ id: 'export-macro', name: 'Export', effects: [step] });
	await library.flush();
	const durableBefore = await store.loadSetting(EFFECT_MACRO_LIBRARY_SETTING_KEY);
	const historySize = controller.getSnapshot().history.undoEntries.length;
	const fileService = createAudioEditorFileService();
	let edits = 0;
	function Manager() {
		const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
		const [draft, setDraft] = useState<typeof original | null>(original);
		return <AudioEditorMacroManagerDialog isOpen productId="soundscaper" controller={controller}
			snapshot={snapshot} copy={ENGLISH_COPY} locale="en" fileService={fileService} draft={draft}
			onDraftChange={(next: typeof original | null) => { edits += 1; setDraft(next); }} onClose={() => undefined} />;
	}
	const { dom, root, cleanup } = mount();
	try {
		await act(async () => root.render(<Manager />));
		await act(async () => reactProps(dom.one('[data-macro-step-cell="0"]')).onClick!({}));
		const textarea = dom.one('textarea');
		const originalJson = JSON.stringify(savedData, null, 2);
		const changeAndBlur = async (draft: string) => {
			await act(async () => reactProps(textarea).onChange!({ currentTarget: { value: draft } }));
			await act(async () => reactProps(textarea).onBlur!());
		};
		await changeAndBlur('{}');
		assert.equal(dom.one('[role="alert"]').textContent, 'An Audacity macro step must have one command, macro reference, or custom identifier.');
		assert.equal(textarea.value, '{}');
		await changeAndBlur(originalJson);
		assert.equal(dom.container.querySelectorAll('[role="alert"]').length, 0);
		assert.equal(edits, 0);
		assert.deepEqual(await store.loadSetting(EFFECT_MACRO_LIBRARY_SETTING_KEY), durableBefore);
		const changedData = { ...savedData, data: { format: 'flac' } };
		await changeAndBlur(JSON.stringify(changedData));
		await library.flush();
		const durable = await store.loadSetting(EFFECT_MACRO_LIBRARY_SETTING_KEY) as { macros: Array<typeof original> };
		assert.deepEqual(durable.macros.find(macro => macro.id === original.id)?.effects,
			[{ ...step, params: { step: changedData } }]);
		assert.equal(edits, 1);
		assert.equal(controller.getSnapshot().history.undoEntries.length, historySize);
	} finally { await cleanup(); }
});

function mount() {
	const dom = installReactTestDom();
	const root = createRoot(dom.container as unknown as Element);
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const priorAct = globals.IS_REACT_ACT_ENVIRONMENT;
	const priorReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
	globals.IS_REACT_ACT_ENVIRONMENT = true;
	Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
	return { dom, root, cleanup: async () => {
		await act(async () => root.unmount());
		dom.restore();
		globals.IS_REACT_ACT_ENVIRONMENT = priorAct;
		if (priorReact) Object.defineProperty(globalThis, 'React', priorReact);
		else Reflect.deleteProperty(globalThis, 'React');
	} };
}
