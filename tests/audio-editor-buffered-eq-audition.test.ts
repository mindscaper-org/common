/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { resampleChannelsWindowedSinc } from '../src/common/editor/controller/source/source-audio.ts';
import { createBufferedEqPreview } from '../src/common/editor/controller/effects/internal/buffered-eq-preview.ts';
import { normalizeParametricEqParams } from '../src/common/editor/parametric-eq/parameters.js';
import { loadParametricEqWasmModule } from '../src/common/editor/parametric-eq/wasm-loader.js';
import { ParametricEqWasmRuntime } from '../src/common/editor/parametric-eq/wasm-runtime.js';
import { selectionParametricEqConfiguration } from '../src/common/editor/selection-effect-eq-sample-rate.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { deferred, waitFor } from './helpers/async-test-control.ts';

const sampleRate = 1000;
const pcm = Float32Array.from({ length: 6500 }, (_, frame) =>
	.2 * Math.sin(2 * Math.PI * 80 * frame / sampleRate) + .25 * Math.sin(2 * Math.PI * 480 * frame / sampleRate));
const params = normalizeParametricEqParams({ outputGain: -6, bands: [
	{ id: 'outside', type: 'highpass', frequency: 350, slope: 48, enabled: false, q: .8, gain: 0 },
	{ id: 'inside', type: 'lowpass', frequency: 240, slope: 24, enabled: true, q: .8, gain: 0 },
] });

async function nativeResponse(source: Float32Array, auditionBandId: string | null) {
	const mapped = selectionParametricEqConfiguration(sampleRate, params);
	const wasm = await loadParametricEqWasmModule();
	const dsp = new ParametricEqWasmRuntime(wasm, { sampleRate: mapped.sampleRate, channelCount: 1 });
	dsp.configure(mapped.params, { mode: 'immediate', auditionBandId });
	const result = new Float32Array(source.length);
	for (let start = 0; start < source.length; start += 128) {
		const stop = Math.min(start + 128, source.length);
		dsp.process([source.subarray(start, stop)], [result.subarray(start, stop)]);
	}
	return result;
}

test('EQ worker renders a preview-only band at the source rate without changing Apply', async () => {
	const previousHandler = Object.getOwnPropertyDescriptor(globalThis, 'onmessage');
	const previousPost = Object.getOwnPropertyDescriptor(globalThis, 'postMessage');
	const received: Array<Readonly<{ type?: string; channels?: Float32Array[] }>> = [];
	Object.defineProperty(globalThis, 'postMessage', { configurable: true, value: (data: typeof received[number]) => { received.push(data); } });
	try {
		await import('../src/common/editor/selection-effects-worker.js');
		const dispatch = globalThis.onmessage as ((event: MessageEvent) => Promise<void>) | null;
		assert.ok(dispatch);
		const wasmModule = await loadParametricEqWasmModule();
		const bands = { auditionBandId: 'outside', beforeChannels: [pcm.subarray(0, 500)] };
		const channels = [pcm.subarray(500, 3000)];
		for (const operation of ['audition-eq', 'apply']) {
			await dispatch(new MessageEvent('message', { data: {
				operation, effectType: 'eq', params, sampleRate, channels, wasmModule, ...bands, context: bands,
			} }));
		}
		assert.deepEqual(received.map(response => response.type), ['result', 'result']);
		equalPcm(received[0]?.channels?.[0], (await nativeResponse(pcm.subarray(0, 3000), 'outside')).subarray(500));
		equalPcm(received[1]?.channels?.[0], (await nativeResponse(pcm.subarray(0, 3000), null)).subarray(500));
	} finally {
		if (previousHandler) Object.defineProperty(globalThis, 'onmessage', previousHandler);
		else Reflect.deleteProperty(globalThis, 'onmessage');
		if (previousPost) Object.defineProperty(globalThis, 'postMessage', previousPost);
		else Reflect.deleteProperty(globalThis, 'postMessage');
	}
});

test('selection EQ audibly enters and leaves native buffered Audition while preserving the original selection', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	try {
		const playback = await engine.getAudioContext({ resume: true });
		assert.ok(playback instanceof AudioContext);
		const played: Array<{ source: AudioBufferSourceNode; when: number; offset: number }> = [];
		const createSource = playback.createBufferSource.bind(playback);
		context.mock.method(playback, 'createBufferSource', () => {
			const source = createSource();
			const start = source.start.bind(source);
			context.mock.method(source, 'start', (when = 0, offset = 0) => {
				played.push({ source, when, offset });
				start(when, offset);
			});
			return source;
		});
		const wav = new File([Uint8Array.from(encodeWav([pcm], { sampleRate, float: true }))], 'Native audio.wav', { type: 'audio/wav' });
		await controller.actions.project.importFiles([wav]);
		const [clip] = controller.project?.clips ?? [], [original] = controller.project?.sources ?? [];
		assert.ok(clip?.kind === 'audio' && original?.kind === 'audio');
		controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame: 500, endFrame: 6500 });

		assert.equal(await controller.actions.effects.previewSelection({ type: 'eq', params }), true);
		assert.equal(controller.getSnapshot().effects.canAuditionParametricEqPreview, true);
		assert.equal(controller.getSnapshot().effects.bufferedParametricEqAuditionBandId, null);
		const full = played[0]?.source.buffer;
		assert.ok(full);
		const expectedFull = (await nativeResponse(pcm, null)).subarray(500);
		equalPcm(full.getChannelData(0), resampleChannelsWindowedSinc([expectedFull], sampleRate, playback.sampleRate, full.length)[0]!);
		await waitFor(() => playback.currentTime > played[0]!.when + .04, 'running bounded EQ preview');
		assert.equal(await controller.actions.effects.auditionSelectionParametricEq('outside'), true);
		assert.equal(controller.getSnapshot().effects.bufferedParametricEqAuditionBandId, 'outside');
		const isolated = played[1]?.source.buffer;
		assert.ok(isolated);
		assert.ok(played[1]!.offset > 0);
		assert.equal(isolated.sampleRate, playback.sampleRate);
		const expected = (await nativeResponse(pcm, 'outside')).subarray(500);
		equalPcm(isolated.getChannelData(0), resampleChannelsWindowedSinc([expected], sampleRate, playback.sampleRate, isolated.length)[0]!);
		assert.ok(isolated.getChannelData(0).some((sample, index) => sample !== full.getChannelData(0)[index]));
		assert.equal(controller.actions.effects.readSelectionParametricEqSpectrum('output', new Float32Array(2)), null);

		assert.equal(await controller.actions.effects.auditionSelectionParametricEq(null), true);
		assert.equal(played[2]?.source.buffer, full);
		assert.ok(played[2]!.offset >= played[1]!.offset);
		assert.equal(controller.getSnapshot().effects.bufferedParametricEqAuditionBandId, null);
		assert.deepEqual(controller.getSnapshot().effects.selectionParams, params);
		assert.equal(controller.project?.clips[0]?.sourceId, original.id);
		assert.deepEqual((await store.readSourceChunk(original.storageKey, 0))?.channels[0], pcm);
		const outdated = controller.actions.effects.auditionSelectionParametricEq('inside');
		controller.actions.effects.setSelectionParams({ outputGain: -8 });
		assert.equal(await outdated, false);
		assert.equal(controller.getSnapshot().effects.previewing, false);
		assert.equal(played.length, 3, 'an edited configuration retires the pending audition');

		assert.equal(await controller.actions.effects.previewSelection({ type: 'eq' }), true);
		const stopped = controller.actions.effects.auditionSelectionParametricEq('outside');
		controller.actions.effects.cancelPreview();
		assert.equal(await stopped, false);
		assert.equal(controller.getSnapshot().effects.previewing, false);
		assert.equal(played.length, 4, 'Stop preview prevents a delayed replacement');
	} finally {
		await controller.dispose();
		await native.dispose();
	}
});

function equalPcm(actual: Float32Array | undefined, expected: Float32Array) {
	assert.ok(actual);
	assert.equal(actual.length, expected.length);
	assert.equal(actual.findIndex((sample, index) => !Object.is(sample, expected[index])), -1,
		'The complete native PCM matches the independently configured reference');
}

function auditionFixture() {
	const full = { duration: 6 } as AudioBuffer;
	const requests: { bandId: string; signal: AbortSignal; buffer: ReturnType<typeof deferred<AudioBuffer>> }[] = [];
	const starts: Array<{ buffer: AudioBuffer; when: number; offset: number }> = [];
	const clock = { currentTime: 10, createBufferSource() {
		const node = { buffer: null as AudioBuffer | null, onended: null as (() => void) | null,
			start(when: number, offset: number) { assert.ok(node.buffer); starts.push({ buffer: node.buffer, when, offset }); },
			stop() {}, connect() {}, disconnect() {} };
		nodes.push(node);
		return node;
	} };
	const nodes: Array<{ onended: (() => void) | null }> = [];
	let current = true;
	let published = 0;
	const preview = createBufferedEqPreview({
		context: clock as unknown as AudioContext, destination: {} as AudioNode, fullBuffer: full,
		bandIds: new Set(['first', 'second']), isCurrent: () => current, publish: () => { published += 1; },
		renderBand(bandId, signal) {
			const buffer = deferred<AudioBuffer>();
			requests.push({ bandId, signal, buffer });
			return buffer.promise;
		},
	});
	preview.start();
	return { preview, requests, starts, clock, nodes, full, published: () => published, invalidate: () => { current = false; } };
}

test('only the latest rendered band changes buffered EQ playback and reuses the full buffer on exit', async () => {
	const { preview, requests, starts, clock, nodes, full, published } = auditionFixture();
	const first = preview.audition('first'), second = preview.audition('second');
	assert.equal(requests[0]?.signal.aborted, true);
	assert.equal(preview.bufferedAuditionBandId, null);
	assert.equal(starts.length, 1);
	clock.currentTime += 2;
	const isolated = { duration: 6 } as AudioBuffer;
	const oldEnded = nodes[0]?.onended;
	requests[1]!.buffer.resolve(isolated);
	assert.equal(await second, true);
	requests[0]!.buffer.resolve({ duration: 6 } as AudioBuffer);
	assert.equal(await first, false);
	oldEnded?.();
	assert.equal(preview.bufferedAuditionBandId, 'second');
	assert.deepEqual(starts[1], { buffer: isolated, when: 12, offset: 2 });
	clock.currentTime += 1;
	assert.equal(await preview.audition(null), true);
	assert.deepEqual(starts[2], { buffer: full, when: 13, offset: 3 });
	assert.equal(preview.bufferedAuditionBandId, null);
	assert.equal(published(), 2);
	preview.stop();
});

for (const reason of ['Stop', 'natural end', 'target change'] as const) test(`an audition completing after ${reason} cannot restart the preview`, async () => {
	const { preview, requests, starts, nodes, published, invalidate } = auditionFixture();
	const pending = preview.audition('first');
	if (reason === 'Stop') preview.stop();
	else if (reason === 'natural end') nodes[0]?.onended?.();
	else invalidate();
	if (reason !== 'target change') assert.equal(requests[0]?.signal.aborted, true);
	requests[0]!.buffer.resolve({ duration: 6 } as AudioBuffer);
	assert.equal(await pending, false);
	assert.equal(starts.length, 1);
	assert.equal(published(), 0);
	preview.stop();
});
