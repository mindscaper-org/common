/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeParametricEqParams } from '../src/common/editor/parametric-eq/parameters.js';
import { loadParametricEqWasmModule } from '../src/common/editor/parametric-eq/wasm-loader.js';
import { applyAudioSelectionEffectAsync } from '../src/common/editor/selection-effects-runtime.js';
import { assertPcmSamplesEqual } from './helpers/assert-pcm-samples.ts';
import { lowClockPcmFixture } from './helpers/low-clock-pcm-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sourceSampleRate = 1_000;
const outputGain = -6;
const gainMultiplier = 10 ** (outputGain / 20);
const filter = {
	id: 'high-pass',
	type: 'highpass',
	enabled: true,
	frequency: 125,
	gain: 0,
	q: 1,
	slope: 12,
};
const configurations = [
	{ name: 'no bands', params: { outputGain, bands: [] } },
	{ name: 'disabled filter', params: { outputGain, bands: [{ ...filter, enabled: false }] } },
	{ name: 'default neutral bands', params: normalizeParametricEqParams({ outputGain }) },
] as const;

for (const { name, params } of configurations) {
	test(`Source Editor Parametric EQ applies output gain with ${name} at the native clock`, async (context) => {
		const { controller, store } = await controllerSession(context);
		const { file, channel } = lowClockPcmFixture(sourceSampleRate);
		await controller.actions.project.importFiles([file]);
		const clip = controller.project?.clips[0];
		const original = controller.project?.sources.find((source) => source.id === clip?.sourceId);
		assert.ok(clip?.kind === 'audio' && original?.kind === 'audio');
		assert.equal(original.sampleRate, sourceSampleRate);
		const startFrame = 250;
		const endFrame = 750;
		controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame, endFrame });
		await controller.actions.effects.setSelectionType('eq');
		await controller.actions.effects.applySelection({ type: 'eq', params });

		const updated = controller.project?.clips[0];
		const result = controller.project?.sources.find((source) => source.id === updated?.sourceId);
		assert.ok(updated?.kind === 'audio' && result?.kind === 'audio');
		assert.notEqual(result.id, original.id);
		assert.equal(result.sampleRate, sourceSampleRate);
		assert.equal(result.frameCount, original.frameCount);
		assert.equal(updated.timelineStartFrame, clip.timelineStartFrame);
		assert.equal(updated.durationFrames, clip.durationFrames);
		const chunk = await store.readSourceChunk(result.storageKey, 0);
		assert.ok(chunk);
		assertPcmSamplesEqual(chunk.channels[0], Float32Array.from(channel, (value, frame) => (
			frame >= startFrame && frame < endFrame ? value * gainMultiplier : value
		)));
		controller.actions.edit.undo();
		assert.equal(controller.project?.clips[0]?.sourceId, original.id);
	});

	test(`buffered Parametric EQ with ${name} matches the current native WASM gain`, async () => {
		const wasmModule = await loadParametricEqWasmModule();
		const pcm = Float32Array.from({ length: 270 }, (_, frame) => (frame % 31 - 15) / 32);
		const channels = [pcm, pcm.slice().reverse()];
		const expected = await applyAudioSelectionEffectAsync('eq', channels, 48_000, params, { wasmModule });
		const result = await applyAudioSelectionEffectAsync('eq', channels, sourceSampleRate, params, { wasmModule });
		assert.deepEqual(result, expected);
	});
}

test('buffered Parametric EQ keeps actual filters on their supported sample clocks', async () => {
	const wasmModule = await loadParametricEqWasmModule();
	const params = normalizeParametricEqParams({ outputGain, bands: [filter] });
	const channels = [Float32Array.of(0.25, 0.125, -0.5)];
	await assert.rejects(() => applyAudioSelectionEffectAsync('eq', channels, sourceSampleRate, params, { wasmModule }),
		/Parametric EQ sampleRate must be an integer between 8000 and 768000/u);
	const filtered = await applyAudioSelectionEffectAsync('eq', channels, 48_000, params, { wasmModule });
	assert.notDeepEqual(filtered, [Float32Array.from(channels[0]!, (sample) => sample * gainMultiplier)]);
});
