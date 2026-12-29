/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { resampleChannelsWindowedSinc } from '../src/common/editor/controller/source/source-audio.ts';
import { normalizeParametricEqParams } from '../src/common/editor/parametric-eq/parameters.js';
import { loadParametricEqWasmModule } from '../src/common/editor/parametric-eq/wasm-loader.js';
import { auditionSelectionParametricEq } from '../src/common/editor/selection-effects.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { deferred, waitFor } from './helpers/async-test-control.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

test('converted gain-only EQ auditions native PCM and returns to live gain and spectrum at the elapsed position', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const rate = 1000;
	const samples = createFixtureSamples(6500, (i) => .23 * Math.sin(2 * Math.PI * 480 * i / rate));
	const params = normalizeParametricEqParams({ outputGain: -6, bands: [
		{ id: 'outside', type: 'highpass', frequency: 350, slope: 48, enabled: false, q: .8, gain: 0 },
	] });
	const playback = await engine.getAudioContext({ resume: true });
	assert.ok(playback instanceof AudioContext);
	const destination = engine.getPlaybackDestination();
	const tap = playback.createScriptProcessor(256, 1, 1);
	destination.connect(tap);
	tap.connect(playback.destination);
	const rmsBuffer = (buffer: AudioBuffer) => {
		const part = buffer.getChannelData(0).subarray(buffer.sampleRate, 2 * buffer.sampleRate);
		return Math.sqrt(part.reduce((sum, value) => sum + value ** 2, 0) / part.length);
	};
	const receiveEnergy = async (expected: number) => {
		let matched = 0, energy = 0;
		const observed: number[] = [];
		tap.onaudioprocess = ({ inputBuffer }) => {
			const channel = inputBuffer.getChannelData(0);
			const rms = Math.sqrt(channel.reduce((sum, value) => sum + value ** 2, 0) / channel.length);
			observed.push(rms);
			if (Math.abs(rms - expected) < expected * .08) { matched++; energy += rms; }
		};
		try {
			await waitFor(() => matched >= 8, 'stable monitored PCM', { turns: 200, delayMs: 5 });
		} catch (error) {
			console.info(JSON.stringify({ expected, observed: observed.slice(-25), time: playback.currentTime }));
			throw error;
		}
		return energy / matched;
	};
	const stockCreate = engine.createParametricEqPreview.bind(engine);
	type LivePreview = NonNullable<Awaited<ReturnType<typeof stockCreate>>>;
	const live: LivePreview[] = [];
	let restoreFailure: DOMException | null = null;
	let unavailable = false;
	let restoreGate: ReturnType<typeof deferred<void>> | null = null;
	context.mock.method(engine, 'createParametricEqPreview', async (...args: Parameters<typeof stockCreate>) => {
		if (restoreFailure) throw restoreFailure;
		if (unavailable) return null;
		const effect = await stockCreate(...args);
		if (effect) live.push(effect);
		await restoreGate?.promise;
		return effect;
	});
	const starts: Array<{ source: AudioBufferSourceNode; when: number; offset: number }> = [];
	const createSource = playback.createBufferSource.bind(playback);
	context.mock.method(playback, 'createBufferSource', () => {
		const source = createSource();
		const actualStart = source.start.bind(source);
		context.mock.method(source, 'start', (when = 0, offset = 0) => {
			starts.push({ source, when, offset });
			actualStart(when, offset);
		});
		return source;
	});

	try {
		const file = new File([Uint8Array.from(encodeWav([samples], { sampleRate: rate, float: true }))], 'Native gain and audition.wav', { type: 'audio/wav' });
		await controller.actions.project.importFiles([file]);
		const clip = controller.project?.clips[0], original = controller.project?.sources[0];
		assert.ok(clip?.kind === 'audio' && original?.kind === 'audio');
		controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame: 500, endFrame: 6500 });
		assert.equal(await controller.actions.effects.previewSelection({ type: 'eq', params }), true);
		assert.equal(controller.getSnapshot().effects.canAuditionParametricEqPreview, true);
		const first = live[0];
		assert.ok(first && starts[0]?.source === first.source);
		const dryBuffer = first.source.buffer;
		assert.ok(dryBuffer && dryBuffer.sampleRate === playback.sampleRate && dryBuffer.duration === 6);
		const fullRms = await receiveEnergy(rmsBuffer(dryBuffer) * 10 ** (-6 / 20));
		assert.ok(fullRms > .01);
		const spectrum = new Float32Array(2048);
		await waitFor(() => Boolean(first.readSpectrum('output', spectrum)) && spectrum.some(bin => bin > -65), 'wet worklet spectrum', { turns: 80, delayMs: 8 });

		const [processed] = await auditionSelectionParametricEq([samples.subarray(500)], rate, params, 'outside', {
			beforeChannels: [samples.subarray(0, 500)], wasmModule: await loadParametricEqWasmModule(),
		});
		const [converted] = resampleChannelsWindowedSinc([processed], rate, playback.sampleRate, dryBuffer.length);
		assert.equal(await controller.actions.effects.auditionSelectionParametricEq('outside'), true);
		assert.equal(controller.getSnapshot().effects.bufferedParametricEqAuditionBandId, 'outside');
		assert.equal(controller.actions.effects.readSelectionParametricEqSpectrum('output', spectrum), null);
		const isolated = starts[1];
		assert.ok(isolated?.source.buffer && isolated.offset > 0);
		assert.equal(isolated.source.buffer.sampleRate, playback.sampleRate);
		const output = isolated.source.buffer.getChannelData(0);
		assert.equal(output.findIndex((sample, index) => !Object.is(sample, converted?.[index])), -1,
			'native audition matches the complete independently rendered PCM after playback conversion');
		const isolatedRms = await receiveEnergy(rmsBuffer(isolated.source.buffer));
		const nativeChange = 20 * Math.log10(isolatedRms / fullRms);
		assert.ok(Math.abs(nativeChange - (-15.5415142442 + 6)) < 0.4, String(nativeChange));

		restoreFailure = new DOMException('The device could not restore the listening worklet.', 'NetworkError');
		await assert.rejects(async () => controller.actions.effects.auditionSelectionParametricEq(null), error => error === restoreFailure);
		assert.equal(controller.getSnapshot().effects.bufferedParametricEqAuditionBandId, 'outside');
		assert.equal(starts.length, 2, 'the current native band plays through a failed restore');
		restoreFailure = null;

		restoreGate = deferred<void>();
		const returning = Promise.resolve(controller.actions.effects.auditionSelectionParametricEq(null));
		await waitFor(() => live.length === 2, 'prepared return graph');
		controller.actions.effects.setSelectionParams({ outputGain: -12 });
		assert.equal(controller.getSnapshot().effects.bufferedParametricEqAuditionBandId, 'outside');
		assert.equal(starts.length, 2, 'the native band plays until the gain graph is ready');
		restoreGate.resolve();
		restoreGate = null;
		assert.equal(await returning, true);
		const resumed = live[1], start = starts[2];
		assert.ok(resumed && start?.source === resumed.source);
		assert.equal(start.source.buffer, dryBuffer);
		assert.ok(start.offset > isolated.offset && start.offset < dryBuffer.duration);
		const resumedRms = await receiveEnergy(rmsBuffer(dryBuffer) * 10 ** (-12 / 20));
		const gainChange = 20 * Math.log10(resumedRms / fullRms);
		assert.ok(Math.abs(gainChange + 6) < 0.2, String(gainChange));
		await waitFor(() => Boolean(controller.actions.effects.readSelectionParametricEqSpectrum('output', spectrum))
			&& spectrum.some(bin => bin > -65), 'wet worklet spectrum after returning', { turns: 80, delayMs: 8 });
		assert.equal(controller.getSnapshot().effects.bufferedParametricEqAuditionBandId, null);
		assert.deepEqual(controller.getSnapshot().effects.selectionParams, { ...params, outputGain: -12 });
		assert.equal(controller.project?.clips[0]?.sourceId, original.id);
		assert.deepEqual((await store.readSourceChunk(original.storageKey, 0))?.channels[0], samples);

		assert.equal(await controller.actions.effects.auditionSelectionParametricEq('outside'), true);
		unavailable = true;
		assert.equal(await controller.actions.effects.auditionSelectionParametricEq(null), true);
		assert.equal(starts[4]?.source.buffer, dryBuffer);
		assert.ok(starts[4]!.offset >= starts[3]!.offset);
		assert.equal(controller.getSnapshot().effects.bufferedParametricEqAuditionBandId, null);
		assert.equal(controller.actions.effects.readSelectionParametricEqSpectrum('output', spectrum), null);
		await receiveEnergy(rmsBuffer(dryBuffer) * 10 ** (-12 / 20));

		unavailable = false;
		assert.equal(await controller.actions.effects.auditionSelectionParametricEq('outside'), true);
		restoreGate = deferred<void>();
		const superseded = Promise.resolve(controller.actions.effects.auditionSelectionParametricEq(null));
		await waitFor(() => live.length === 3, 'superseded return graph');
		assert.equal(await controller.actions.effects.auditionSelectionParametricEq('outside'), true);
		restoreGate.resolve();
		assert.equal(await superseded, false);
		assert.equal(controller.getSnapshot().effects.bufferedParametricEqAuditionBandId, 'outside');
		assert.equal(starts.length, 6);

		restoreGate = deferred<void>();
		const stopped = Promise.resolve(controller.actions.effects.auditionSelectionParametricEq(null));
		await waitFor(() => live.length === 4, 'stopped return graph');
		controller.actions.effects.cancelPreview();
		restoreGate.resolve();
		assert.equal(await stopped, false);
		assert.equal(controller.getSnapshot().effects.canAuditionParametricEqPreview, false);
		assert.equal(starts.length, 6);
	} finally {
		restoreGate?.resolve();
		tap.onaudioprocess = null;
		destination.disconnect(tap);
		tap.disconnect();
		await controller.dispose();
		await native.dispose();
	}
});
