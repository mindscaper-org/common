/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { loadParametricEqWasmModule } from '../src/common/editor/parametric-eq/wasm-loader.js';
import { SelectionEffectsDialog } from '../src/common/editor/ui/inspector/SelectionEffectsDialog.jsx';
import { createSpectrumIntervalCache } from '../src/common/editor/ui/spectrum-bin-intervals.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { installReactTestDom, reactProps, ReactTestElement } from './helpers/react-test-dom.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

test('the EQ analyser projects native bins on the physical axis below the authored band minimum', () => {
	const intervals = createSpectrumIntervalCache()(800, 20, 20, 2048);
	const visibleBin = 1000;
	const plottedPixel = intervals.findIndex(([first, end]) => first <= visibleBin && end > visibleBin) * 2;
	const expectedPixel = Math.log10((visibleBin * 10 / 2048) / .98) * 799;
	assert.ok(Math.abs(plottedPixel - expectedPixel) < 4);
});

for (const { sampleRate, expectedLabels, cutoffIndex } of [
	{ sampleRate: 4000, expectedLabels: ['10', '100', '1k', '1.96k'], cutoffIndex: Math.round(Math.log(250 / 10) / Math.log(1960 / 10) * 319) },
	{ sampleRate: 21, expectedLabels: ['10', '10.3'], cutoffIndex: 319 },
	{ sampleRate: 20, expectedLabels: ['0.98', '9.8'], cutoffIndex: 319 },
	{ sampleRate: 1, expectedLabels: ['0.049', '0.49'], cutoffIndex: 319 },
]) test(`the Source Editor EQ graph shows native gain and active filter response at ${sampleRate} Hz`, async (context) => {
	const { controller } = await controllerSession(context);
	const bytes = Uint8Array.from(encodeWav([new Float32Array(64).fill(0.25)], { sampleRate, float: true }));
	await controller.actions.project.importFiles([new File([bytes], `${sampleRate} Hz.wav`, { type: 'audio/wav' })]);
	const clip = controller.project?.clips[0];
	assert.ok(clip?.kind === 'audio');
	controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame: 2, endFrame: 62 });
	await controller.actions.effects.setSelectionType('eq');
	assert.equal(controller.actions.effects.readSourceSelectionSampleRate(), sampleRate);

	const dom = installReactTestDom();
	const actGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const priorAct = actGlobal.IS_REACT_ACT_ENVIRONMENT;
	const priorReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
	const priorContext = Object.getOwnPropertyDescriptor(ReactTestElement.prototype, 'getContext');
	actGlobal.IS_REACT_ACT_ENVIRONMENT = true;
	Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
	Object.defineProperty(ReactTestElement.prototype, 'getContext', { configurable: true, value: () => null });
	const { createRoot } = await import('react-dom/client');
	const root = createRoot(dom.container as unknown as Element);
	const render = async (params: Readonly<Record<string, unknown>>) => {
		await act(async () => {
			controller.actions.effects.setSelectionParams(params);
			root.render(<SelectionEffectsDialog isOpen controller={controller}
				snapshot={controller.getSnapshot()} copy={ENGLISH_COPY} fileService={null} onClose={() => undefined} />);
		});
	};
	const graph = () => dom.one('[data-parametric-eq]');
	const curve = () => graph().querySelector('.audio-editor-parametric-eq__response');
	const alert = () => graph().querySelector('[role="alert"]');
	const frequencyLabels = () => dom.one('.audio-editor-parametric-eq__frequency-labels').querySelectorAll('span').map(label => label.textContent);
	const expectGainOnlyCurve = () => {
		assert.equal(alert(), null);
		const points = curve()?.getAttribute('points')?.split(' ') ?? [];
		assert.equal(points.length, 320);
		assert.ok(points.every((point) => point.endsWith(',216.00')), 'the full curve represents -6 dB');
		assert.deepEqual(frequencyLabels(), expectedLabels);
	};
	try {
		await loadParametricEqWasmModule();
		await render({ outputGain: -6 });
		expectGainOnlyCurve();

		await render({ outputGain: -6, bands: [] });
		expectGainOnlyCurve();

		await render({
			outputGain: -6,
			bands: [{ id: 'cut', enabled: false, type: 'highpass', frequency: 250, gain: 0, q: 1, slope: 12 }],
		});
		expectGainOnlyCurve();

		const enabled = dom.one('.audio-editor-parametric-eq__check').querySelector('input');
		assert.ok(enabled);
		await act(async () => { reactProps(enabled).onChange({ currentTarget: { checked: true } }); });
		const band = dom.one('[data-band-id="cut"]');
		assert.equal(band.getAttribute('data-enabled'), 'true');
		assert.equal(band.getAttribute('data-nyquist-limited'), sampleRate === 4000 ? 'false' : 'true');
		assert.match(band.getAttribute('aria-label') ?? '', /250/u);
		assert.equal(alert(), null);
		assert.deepEqual(frequencyLabels(), expectedLabels);
		assert.equal(controller.actions.effects.readSourceSelectionSampleRate(), sampleRate);
		const points = curve()?.getAttribute('points')?.split(' ') ?? [];
		assert.equal(points.length, 320);
		const cutoffY = Number(points[cutoffIndex]?.split(',')[1]);
		assert.ok(cutoffY > 233 && cutoffY < 238, 'the effective physical cutoff is about 3 dB below the −6 dB output gain');
		assert.ok(Number(points[0]?.split(',')[1]) > cutoffY, 'the cut attenuates the bottom of the physical scale');
		if (sampleRate === 4000) assert.ok(Number(points.at(-1)?.split(',')[1]) < 217, 'the top of the band recovers to the output gain');
	} finally {
		await act(async () => { root.unmount(); });
		actGlobal.IS_REACT_ACT_ENVIRONMENT = priorAct;
		if (priorReact) Object.defineProperty(globalThis, 'React', priorReact);
		else Reflect.deleteProperty(globalThis, 'React');
		if (priorContext) Object.defineProperty(ReactTestElement.prototype, 'getContext', priorContext);
		else Reflect.deleteProperty(ReactTestElement.prototype, 'getContext');
		dom.restore();
	}
});
