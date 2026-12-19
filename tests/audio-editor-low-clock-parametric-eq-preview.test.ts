/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PARAMETRIC_EQ_SPECTRUM_FFT_SIZE } from '../src/common/editor/engine/effect-spectrum.ts';
import { normalizeParametricEqParams } from '../src/common/editor/parametric-eq/parameters.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const gainDb = -6;
const quietGain = 10 ** (gainDb / 20);
const filter = { id: 'low-cut', type: 'highpass', enabled: true, frequency: 125, gain: 0, q: 1, slope: 12 };

for (const rate of [1000, 4000]) test(`live gain-only selection EQ previews a ${rate} Hz source on its actual listening graph`, async context => {
	const render = createNodeWebAudioEngineFactory(context);
	const engine = render.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: render.createEngine });
	const playback = await engine.getAudioContext({ resume: true });
	assert.ok(playback instanceof AudioContext);
	const output = engine.getPlaybackDestination();
	const merger = playback.createChannelMerger(2);
	const tap = playback.createScriptProcessor(256, 2, 1);
	output.connect(merger, 0, 1);
	merger.connect(tap);
	tap.connect(playback.destination);
	const played: AudioBufferSourceNode[] = [];
	const createBufferSource = playback.createBufferSource.bind(playback);
	context.mock.method(playback, 'createBufferSource', () => {
		const source = createBufferSource();
		source.connect(merger, 0, 0);
		played.push(source);
		return source;
	});

	let expectedGain = quietGain, matched = 0;
	tap.onaudioprocess = ({ inputBuffer }) => {
		const dry = inputBuffer.getChannelData(0), wet = inputBuffer.getChannelData(1);
		for (let frame = 0; frame < dry.length; frame++) {
			if (Math.abs(dry[frame]!) > .05 && Math.abs(wet[frame]! - dry[frame]! * expectedGain) < 1e-6) matched++;
		}
	};
	const awaitGain = async () => {
		for (let attempt = 0; attempt < 100 && matched < 256; attempt++) await delay(10);
		assert.ok(matched >= 256, `the real wet graph should reach ${expectedGain} times the dry signal; matched ${matched} samples`);
	};
	try {
		const channel = Float32Array.from({ length: 3 * rate }, (_, frame) => .25 * Math.sin(2 * Math.PI * 80 * frame / rate));
		const file = new File([Uint8Array.from(encodeWav([channel], { sampleRate: rate, float: true }))], 'Low-clock voice.wav', { type: 'audio/wav' });
		await controller.actions.project.importFiles([file]);
		const [clip] = controller.project?.clips ?? [], [original] = controller.project?.sources ?? [];
		assert.ok(clip?.kind === 'audio' && original?.kind === 'audio');
		assert.equal(original.sampleRate, rate);
		controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame: rate / 4, endFrame: rate * 9 / 4 });

		const params = normalizeParametricEqParams({ outputGain: gainDb, bands: [filter] });
		const neutral = normalizeParametricEqParams({ ...params, bands: [{ ...filter, enabled: false }] });
		assert.equal(await controller.actions.effects.previewSelection({ type: 'eq', params: neutral }), true);
		const buffer = played.at(-1)?.buffer;
		assert.ok(buffer);
		assert.equal(buffer.sampleRate, rate === 1000 ? playback.sampleRate : rate);
		assert.equal(buffer.duration, 2);
		await awaitGain();
		const spectra = new Float32Array(PARAMETRIC_EQ_SPECTRUM_FFT_SIZE / 2);
		for (const which of ['input', 'output'] as const) {
			let peak = Number.NEGATIVE_INFINITY;
			for (let attempt = 0; attempt < 30 && peak <= -60; attempt++) {
				assert.equal(controller.actions.effects.readSelectionParametricEqSpectrum(which, spectra)?.sampleRate, playback.sampleRate);
				peak = Math.max(...spectra);
				if (peak <= -60) await delay(10);
			}
			assert.ok(peak > -60, `${which} analyser is receiving the live preview, peak ${peak} dB`);
		}
		expectedGain = 1;
		matched = 0;
		controller.actions.effects.setSelectionParams({ outputGain: 0 });
		await awaitGain();
		assert.equal(played.length, 1, 'a live gain change keeps the running graph');
		assert.equal(controller.project?.clips[0]?.sourceId, original.id);

		controller.actions.effects.setSelectionParams({ bands: params.bands });
		if (rate === 1000) {
			assert.equal(controller.getSnapshot().effects.previewing, false);
			await assert.rejects(controller.actions.effects.previewSelection({ type: 'eq', params }), { name: 'NotSupportedError' });
		} else {
			assert.equal(controller.getSnapshot().effects.previewing, true, 'the native buffer path still supports live band changes');
			assert.ok(controller.actions.effects.auditionSelectionParametricEq(filter.id));
			assert.ok(controller.actions.effects.auditionSelectionParametricEq(null));
			controller.actions.effects.cancelPreview();
		}
		assert.equal(controller.project?.clips[0]?.sourceId, original.id);
		const stored = await store.readSourceChunk(original.storageKey, 0);
		assert.deepEqual(stored?.channels[0], channel);
	} finally {
		tap.onaudioprocess = null;
		output.disconnect(merger);
		merger.disconnect();
		tap.disconnect();
		await controller.dispose();
		await render.dispose();
	}
});
