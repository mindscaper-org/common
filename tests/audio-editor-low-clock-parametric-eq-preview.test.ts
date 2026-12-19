/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { resampleChannelsWindowedSinc } from '../src/common/editor/controller/source/source-audio.ts';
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
		assert.equal(controller.getSnapshot().effects.canAuditionParametricEqPreview, rate !== 1000);
		if (rate === 1000) {
			assert.equal(controller.actions.effects.auditionSelectionParametricEq(filter.id), false);
		}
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

const activeFallbacks = [
	{ nativeRate: 1_000, reason: 'browser clock floor' },
	{ nativeRate: 16_000, reason: 'browser refusal at a supported EQ rate' },
	{ nativeRate: 16_000, reason: 'missing live EQ port' },
	{ nativeRate: 16_000, reason: 'missing AudioWorklet module loader' },
	{ nativeRate: 16_000, reason: 'missing AudioWorkletNode constructor' },
] as const;

for (const { nativeRate, reason } of activeFallbacks) test(`active selection EQ previews native-rate PCM with ${reason}`, async context => {
	const render = createNodeWebAudioEngineFactory(context);
	const engine = render.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: render.createEngine });
	try {
		const frequency = nativeRate * .48;
		const channel = Float32Array.from({ length: 3 * nativeRate }, (_, frame) => .25 * Math.sin(2 * Math.PI * frequency * frame / nativeRate));
		const file = new File([Uint8Array.from(encodeWav([channel], { sampleRate: nativeRate, float: true }))], 'Native-rate tone.wav', { type: 'audio/wav' });
		await controller.actions.project.importFiles([file]);
		const [clip] = controller.project?.clips ?? [];
		const original = controller.project?.sources.find(source => source.id === clip?.sourceId);
		assert.ok(clip?.kind === 'audio' && original?.kind === 'audio');
		assert.equal(original.sampleRate, nativeRate);
		const startFrame = nativeRate / 4, endFrame = 9 * nativeRate / 4;
		controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame, endFrame });
		const playback = await engine.getAudioContext({ resume: true });
		assert.ok(playback instanceof AudioContext);
		if (reason === 'browser clock floor') {
			assert.throws(() => playback.createBuffer(1, 2000, nativeRate), { name: 'NotSupportedError' });
		} else {
			assert.equal(playback.createBuffer(1, 2000, nativeRate).sampleRate, nativeRate);
			if (reason === 'missing live EQ port') Object.defineProperty(engine, 'createParametricEqPreview', { value: undefined });
			else if (reason === 'browser refusal at a supported EQ rate') {
				const createBuffer = playback.createBuffer.bind(playback);
				context.mock.method(playback, 'createBuffer', (channels: number, frames: number, rate: number) => {
					if (rate === nativeRate) throw new DOMException('This device refuses this buffer rate.', 'NotSupportedError');
					return createBuffer(channels, frames, rate);
				});
			}
		}
		const rateRefused = reason === 'browser clock floor' || reason === 'browser refusal at a supported EQ rate';
		const expectedRate = rateRefused ? playback.sampleRate : nativeRate;
		const played: AudioBufferSourceNode[] = [];
		const createBufferSource = playback.createBufferSource.bind(playback);
		context.mock.method(playback, 'createBufferSource', () => {
			const node = createBufferSource();
			played.push(node);
			return node;
		});
		const params = normalizeParametricEqParams({ outputGain: 0,
			bands: [{ ...filter, type: 'lowpass', frequency: nativeRate / 4, slope: 48 }] });
		if (reason === 'missing AudioWorklet module loader') {
			assert.equal(typeof engine.createParametricEqPreview, 'function');
			const failure = new DOMException('The processor module could not load.', 'NetworkError');
			const rejectModule = context.mock.method(playback.audioWorklet, 'addModule', () => Promise.reject(failure));
			await assert.rejects(controller.actions.effects.previewSelection({ type: 'eq', params }), error => error === failure);
			assert.equal(controller.getSnapshot().effects.previewing, false);
			assert.equal(played.length, 0);
			rejectModule.mock.restore();
			Object.defineProperty(playback.audioWorklet, 'addModule', { value: undefined });
		} else if (reason === 'missing AudioWorkletNode constructor') {
			assert.equal(typeof engine.createParametricEqPreview, 'function');
			Object.defineProperty(globalThis, 'AudioWorkletNode', { value: undefined });
		}
		assert.equal(await controller.actions.effects.previewSelection({ type: 'eq', params }), true);
		const initial = played.at(-1)?.buffer;
		assert.ok(initial);
		assert.equal(initial.sampleRate, expectedRate);
		assert.equal(initial.duration, 2);
		assert.equal(controller.getSnapshot().effects.previewing, true);
		assert.equal(controller.actions.effects.auditionSelectionParametricEq(filter.id), false);
		assert.equal(controller.actions.effects.readSelectionParametricEqSpectrum('output', new Float32Array(2048)), null);
		controller.actions.effects.setSelectionParams(params);
		assert.equal(controller.getSnapshot().effects.previewing, true, 'unchanged settings retain the playing buffer');
		const revised = normalizeParametricEqParams({ ...params, bands: [{ ...params.bands[0], frequency: nativeRate * .35 }] });
		controller.actions.effects.setSelectionParams(revised);
		assert.equal(controller.getSnapshot().effects.previewing, false, 'a stale filtered buffer is retired');
		assert.equal(await controller.actions.effects.previewSelection({ type: 'eq' }), true);
		const audition = played.at(-1)?.buffer;
		assert.ok(audition);
		assert.equal(played.length, 2);
		assert.equal(audition.duration, 2);
		assert.equal(audition.sampleRate, expectedRate);
		assert.equal(controller.project?.clips[0]?.sourceId, original.id);
		assert.deepEqual((await store.readSourceChunk(original.storageKey, 0))?.channels[0], channel);

		await controller.actions.effects.applySelection({ type: 'eq', params: revised });
		const result = controller.project?.sources.find(source => source.id === controller.project?.clips[0]?.sourceId);
		assert.ok(result?.kind === 'audio');
		assert.notEqual(result.id, original.id);
		assert.equal(result.sampleRate, nativeRate);
		assert.equal(result.frameCount, original.frameCount);
		const processed = (await store.readSourceChunk(result.storageKey, 0))?.channels[0];
		assert.ok(processed);
		assert.deepEqual(processed.subarray(0, startFrame), channel.subarray(0, startFrame));
		assert.deepEqual(processed.subarray(endFrame), channel.subarray(endFrame));
		const nativeSelection = processed.subarray(startFrame, endFrame);
		const [expected] = expectedRate === nativeRate ? [nativeSelection]
			: resampleChannelsWindowedSinc([nativeSelection], nativeRate, expectedRate, audition.length);
		assert.deepEqual(audition.getChannelData(0), expected);
		const energy = (pcm: Float32Array) => pcm.subarray(pcm.length / 4, pcm.length / 2).reduce((sum, value) => sum + value * value, 0);
		assert.ok(energy(audition.getChannelData(0)) > 2 * energy(initial.getChannelData(0)), `a higher cutoff keeps more of the ${frequency} Hz tone`);
	} finally {
		await controller.dispose();
		await render.dispose();
	}
});
