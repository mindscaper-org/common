/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { packParametricEqParams } from '../src/common/editor/parametric-eq/parameters.js';
import { loadParametricEqWasmModule } from '../src/common/editor/parametric-eq/wasm-loader.js';
import { ParametricEqWorkletProcessor } from '../src/common/editor/parametric-eq/worklet.js';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const transitionFrames = 128;
const highPass = { id: 'low-cut', type: 'highpass', enabled: true, frequency: 120, gain: 0, q: 1, slope: 12 };

async function openWorklet(bands: readonly typeof highPass[]) {
	const wasmModule = await loadParametricEqWasmModule();
	const packet = packParametricEqParams({ outputGain: 0, bands });
	const worklet = new ParametricEqWorkletProcessor({
		processorOptions: { wasmModule, sampleRate: 48_000, channelCount: 1, packet },
	});
	interface Message { readonly type: string; readonly status?: string; readonly message?: string }
	const messages: Message[] = [];
	worklet.port.postMessage = (message: Message) => { messages.push(message); };
	let revision = 0;
	const send = (data: Readonly<Record<string, unknown>>, status: string) => {
		worklet.port.onmessage({ data: { ...data, revision: ++revision, transitionFrames } });
		const reply = messages.at(-1);
		assert.equal(reply?.status, status, reply?.message ?? 'Missing worklet status');
		assert.equal(worklet.revision, revision);
	};
	const block = () => {
		const input = [[createFixtureSamples(transitionFrames, (frame) => 0.25 * Math.sin(frame / 30))]];
		const output = [[new Float32Array(transitionFrames)]];
		assert.equal(worklet.process(input, output), true);
		assert.ok(output[0]![0]!.every(Number.isFinite));
		assert.ok(output[0]![0]!.some((sample) => sample !== 0));
	};
	return { worklet, send, block, messages };
}

for (const type of ['peaking', 'highpass']) test(`one ${type} band crossfades into audition and back`, async () => {
	const { worklet, send, block, messages } = await openWorklet([{ ...highPass, type }]);
	const frequencies = [40, 1000, 6000];
	const original = worklet.runtime.evaluateResponse(frequencies);
	block();

	send({ type: 'audition', bandId: highPass.id }, 'audition');
	assert.equal(worklet.runtime.transitioning, true);
	block();
	assert.equal(worklet.runtime.transitioning, false);
	assert.notDeepEqual(worklet.runtime.evaluateResponse(frequencies), original);

	send({ type: 'audition', bandId: null }, 'audition');
	assert.equal(worklet.runtime.transitioning, true);
	block();
	assert.equal(worklet.runtime.transitioning, false);
	assert.deepEqual(worklet.runtime.evaluateResponse(frequencies), original);
	assert.ok(messages.every((message) => message.type !== 'error'));
});

test('switching auditioned band IDs crossfades even when both have the same band type', async () => {
	const second = { ...highPass, id: 'other-cut', frequency: 1000 };
	const { worklet, send, block } = await openWorklet([highPass, second]);
	send({ type: 'audition', bandId: highPass.id }, 'audition');
	block();
	const firstResponse = worklet.runtime.evaluateResponse([500]);
	send({ type: 'audition', bandId: second.id }, 'audition');
	assert.equal(worklet.runtime.transitioning, true);
	block();
	assert.notDeepEqual(worklet.runtime.evaluateResponse([500]), firstResponse);
});

test('changing a cut slope during audition crossfades while a frequency edit smooths', async () => {
	const second = { ...highPass, id: 'other-cut', frequency: 1000 };
	const { worklet, send, block } = await openWorklet([highPass, second]);
	send({ type: 'audition', bandId: highPass.id }, 'audition');
	block();
	const original = worklet.runtime.evaluateResponse([500]);
	const retuned = { ...highPass, frequency: 240 };

	send({ type: 'configure', packet: packParametricEqParams({ outputGain: 0, bands: [retuned, second] }), mode: 'smooth' }, 'configured');
	assert.equal(worklet.runtime.transitioning, false);
	assert.deepEqual(worklet.runtime.evaluateResponse([500]), original, 'the current response is retained at the start of smoothing');
	block();
	assert.notDeepEqual(worklet.runtime.evaluateResponse([500]), original);

	const steeper = packParametricEqParams({ outputGain: 0, bands: [{ ...retuned, slope: 48 }, second] });
	send({ type: 'configure', packet: steeper, mode: 'smooth' }, 'configured');
	assert.equal(worklet.runtime.transitioning, true);
	block();
	assert.equal(worklet.runtime.transitioning, false);
});
