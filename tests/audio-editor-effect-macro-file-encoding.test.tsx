/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import React, { act, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { EFFECT_MACRO_LIBRARY_SETTING_KEY } from '../src/common/editor/controller/effects/effect-macro-library-service.ts';
import { pluginEffectType } from '../src/common/editor/effect-plugin-identity.ts';
import { FORMAT_FILE_FAILURE_COPY } from '../src/common/i18n/editor-format-file-failure-copy.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import AudioEditorMacroManagerDialog from '../src/common/editor/ui/inspector/AudioEditorMacroManagerDialog.jsx';
import PluginEffectPresetHeader from '../src/common/editor/ui/inspector/PluginEffectPresetHeader.tsx';
import { SelectionEffectsDialog } from '../src/common/editor/ui/inspector/SelectionEffectsDialog.jsx';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { installReactTestDom, reactProps, type ReactTestElement } from './helpers/react-test-dom.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

for (const encoding of ['utf-8', 'utf-16le', 'utf-16be'] as const) {
	test(`the plug-in preset picker stores an exact ${encoding} preset through the real library`, async context => {
		const { controller, store } = await controllerSession(context);
		const presets = controller.actions.effects.presets;
		const effectType = pluginEffectType('generator', 'tone');
		const original = await presets.save({ effectType, name: 'Café 𝄞', params: { frequency: 660, amplitude: 0.125 } });
		const text = presets.export(original.id);
		await presets.delete(original.id);
		const historySize = controller.getSnapshot().history.undoEntries.length;
		const { dom, root, cleanup } = mount();
		try {
			await act(async () => root.render(<PluginEffectPresetHeader controller={controller} copy={ENGLISH_COPY}
				effectType={effectType} name="Tone" resetKey="tone" read={() => ({})} apply={() => undefined} />));
			const input = dom.one('[data-effect-preset-file]');
			await selectFile(input, 'tone.json', '{');
			assert.match(dom.one('[role="alert"]').textContent, /^Invalid effect preset JSON:/u);
			assert.deepEqual(presets.list(effectType), []);
			if (encoding === 'utf-16le') {
				await selectFile(input, 'tone.json', Uint8Array.of(0xff, 0xfe, 0x7b));
				assert.ok(dom.find('[role="alert"]'));
				assert.deepEqual(presets.list(effectType), []);
			}
			await selectFile(input, 'tone.json', withBom(text, encoding));
			assert.equal(dom.container.querySelectorAll('[role="alert"]').length, 0,
				dom.container.querySelectorAll('[role="alert"]')[0]?.textContent);
			assert.deepEqual(presets.list(effectType), [original]);
			const durable = await store.loadSetting('audio-editor-effect-presets-v1') as { presets: unknown[] };
			assert.deepEqual(durable.presets, [original]);
			assert.equal(controller.getSnapshot().history.undoEntries.length, historySize);
		} finally { await cleanup(); }
	});
}

test('the built-in effect picker imports an Audacity preset with its explicit UTF-16 BOM', async context => {
	const { controller, store } = await controllerSession(context);
	const effectType = 'audacity-reverb';
	await controller.actions.effects.setSelectionType(effectType);
	const fileService = createAudioEditorFileService();
	function Dialog() {
		const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
		return <SelectionEffectsDialog isOpen controller={controller} copy={ENGLISH_COPY}
			snapshot={snapshot} fileService={fileService} onClose={() => undefined} />;
	}
	const { dom, root, cleanup } = mount();
	try {
		await act(async () => root.render(<Dialog />));
		const input = dom.one('[data-effect-preset-file]');
		await selectFile(input, 'Café.json', '{');
		assert.ok(dom.container.textContent.includes(FORMAT_FILE_FAILURE_COPY.presetJson));
		const authored = 'Reverb:RoomSize="82" Reverberance="71"';
		await selectFile(input, 'Café.txt', withBom(authored, 'utf-16le'));
		const presets = controller.actions.effects.presets.list(effectType).filter(preset => preset.name === 'Café');
		assert.equal(presets.length, 1, dom.container.querySelector('[role="alert"]')?.textContent ?? 'Expected the imported preset.');
		assert.equal(presets[0]?.params.roomSize, 82);
		assert.equal(presets[0]?.params.reverberance, 71);
		const durable = await store.loadSetting('audio-editor-effect-presets-v1') as { presets: unknown[] };
		assert.deepEqual(durable.presets, presets);
	} finally { await cleanup(); }
});

for (const kind of ['Audacity 4.1 JSON', 'Audacity text'] as const) {
	test(`the macro picker stores a BOM-marked ${kind} macro without running it`, async context => {
		const { controller, store } = await controllerSession(context);
		const library = controller.actions.macros.library;
		const historySize = controller.getSnapshot().history.undoEntries.length;
		const fileService = createAudioEditorFileService();
		function Manager() {
			const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
			const [draft, setDraft] = useState(snapshot.macros.library[0] ?? null);
			return <AudioEditorMacroManagerDialog isOpen productId="soundscaper" controller={controller}
				snapshot={snapshot} copy={ENGLISH_COPY} locale="en" fileService={fileService} draft={draft}
				onDraftChange={setDraft} onClose={() => undefined} />;
		}
		const { dom, root, cleanup } = mount();
		try {
			await act(async () => root.render(<Manager />));
			const input = dom.one('[data-macro-import-file]');
			const name = 'Café macro';
			const legacy = kind === 'Audacity text';
			const nativeStep = { custom: 'importexport/export/audio', data: { format: 'wav' } };
			const text = legacy ? 'SelectAll:' : JSON.stringify({
				metadata: { fileVersion: '1.0' }, name, steps: [nativeStep],
			});
			const fileName = legacy ? `${name}.txt` : 'review.aumacro';
			await selectFile(input, fileName, withBom(text, 'utf-16be'));
			await library.flush();
			const entry = library.list().find(macro => macro.name === name);
			assert.ok(entry, dom.container.querySelector('[role="alert"]')?.textContent ?? 'Expected the imported macro.');
			assert.equal(entry.effects.length, 1);
			assert.equal(entry.effects[0]?.command, legacy ? 'SelectAll' : 'Audacity41Step');
			if (!legacy) assert.equal(JSON.stringify(entry.effects[0]?.params), JSON.stringify({ step: nativeStep }));
			const durable = await store.loadSetting(EFFECT_MACRO_LIBRARY_SETTING_KEY) as { macros: typeof entry[] };
			assert.deepEqual(durable.macros.find(macro => macro.id === entry.id), structuredClone(entry));
			assert.equal(controller.getSnapshot().history.undoEntries.length, historySize);
		} finally { await cleanup(); }
	});
}

function withBom(text: string, encoding: 'utf-8' | 'utf-16le' | 'utf-16be') {
	const bytes = Buffer.from(`\uFEFF${text}`, encoding === 'utf-8' ? 'utf8' : 'utf16le');
	if (encoding === 'utf-16be') bytes.swap16();
	return Uint8Array.from(bytes);
}

async function selectFile(input: ReactTestElement, name: string, content: BlobPart) {
	const file = new File([content], name);
	await act(async () => {
		reactProps(input).onChange!({ currentTarget: { value: file.name, files: [file] } });
		await waitForImmediate();
	});
}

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
