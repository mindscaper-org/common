/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { processParametricEqChannelsWasm } from '../src/common/editor/parametric-eq/destructive.js';
import { normalizeParametricEqParams } from '../src/common/editor/parametric-eq/parameters.js';
import { loadParametricEqWasmModule } from '../src/common/editor/parametric-eq/wasm-loader.js';
import { applyAudioSelectionEffectAsync } from '../src/common/editor/selection-effects-runtime.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { assertPcmSamplesEqual } from './helpers/assert-pcm-samples.ts';
import { lowClockPcmFixture } from './helpers/low-clock-pcm-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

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
		const pcm = createFixtureSamples(270, (frame) => (frame % 31 - 15) / 32);
		const channels = [pcm, pcm.slice().reverse()];
		const expected = await applyAudioSelectionEffectAsync('eq', channels, 48_000, params, { wasmModule });
		const result = await applyAudioSelectionEffectAsync('eq', channels, sourceSampleRate, params, { wasmModule });
		assert.deepEqual(result, expected);
	});
}

test('Source Editor Parametric EQ filters exactly the selected frames at the native clock', async context => {
	const { controller, store } = await controllerSession(context);
	const { file, channel } = lowClockPcmFixture(sourceSampleRate);
	await controller.actions.project.importFiles([file]);
	const clip = controller.project?.clips[0];
	assert.ok(clip?.kind === 'audio');
	const sourceId = clip.sourceId;
	const original = controller.project?.sources.find(source => source.id === sourceId);
	assert.ok(original?.kind === 'audio');
	const startFrame = 250;
	const endFrame = 750;
	const params = normalizeParametricEqParams({ outputGain, bands: [filter] });
	controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame, endFrame });
	await controller.actions.effects.setSelectionType('eq');
	await controller.actions.effects.applySelection({ type: 'eq', params });
	const updated = controller.project?.clips[0];
	assert.ok(updated?.kind === 'audio');
	const rendered = controller.project?.sources.find(source => source.id === updated.sourceId);
	assert.ok(rendered?.kind === 'audio');
	assert.notEqual(rendered.id, original.id);
	assert.deepEqual([rendered.sampleRate, rendered.frameCount, updated.timelineStartFrame, updated.durationFrames],
		[sourceSampleRate, original.frameCount, clip.timelineStartFrame, clip.durationFrames]);
	const wasmModule = await loadParametricEqWasmModule();
	const [reference] = await processParametricEqChannelsWasm([channel], 8_000, {
		outputGain, bands: [{ ...filter, frequency: 1_000 }],
	}, { wasmModule });
	assert.ok(reference);
	const chunk = await store.readSourceChunk(rendered.storageKey, 0);
	const originalChunk = await store.readSourceChunk(original.storageKey, 0);
	assertPcmSamplesEqual(originalChunk?.channels[0], channel);
	assertPcmSamplesEqual(chunk?.channels[0], Float32Array.from(channel, (value, frame) => (
		frame >= startFrame && frame < endFrame ? reference[frame]! : value
	)));
	controller.actions.edit.undo();
	assert.equal(controller.project?.clips[0]?.sourceId, original.id);
});

test('buffered Parametric EQ retains matched filter shape and effective cutoff near Nyquist', async () => {
	const wasmModule = await loadParametricEqWasmModule();
	const bands = [filter, { ...filter, id: 'bell', type: 'peaking', frequency: 225, gain: -9, q: 4.5 },
		{ ...filter, id: 'shelf', type: 'lowshelf', frequency: 10, gain: 6 },
		{ ...filter, id: 'upper-shelf', type: 'highshelf', frequency: 260, gain: -3 },
		{ ...filter, id: 'high-cut', type: 'lowpass', frequency: 24_000, slope: 48 }];
	const params = normalizeParametricEqParams({ outputGain, bands });
	const untouched = structuredClone(params);
	const channels = [createFixtureSamples(1_259, (frame) => (frame % 23 - 11) / 32), new Float32Array(1_259)];
	for (const { rate, coreRate, frequencies } of [
		{ rate: 1_000, coreRate: 8_000, frequencies: [1000, 1800, 80, 2080, 3920] },
		{ rate: 6_000, coreRate: 12_000, frequencies: [250, 450, 20, 520, 5880] },
		{ rate: 8_000, coreRate: 8_000, frequencies: [125, 225, 10, 260, 24_000] },
	]) {
		const reference = await processParametricEqChannelsWasm(channels, coreRate, {
			outputGain, bands: bands.map((band, index) => ({ ...band, frequency: frequencies[index] })),
		}, { wasmModule });
		const filtered: Float32Array[] = await applyAudioSelectionEffectAsync('eq', channels, rate, params, { wasmModule });
		assertPcmSamplesEqual(filtered[0], reference[0]!, `${rate} Hz filtered audio`);
		assertPcmSamplesEqual(filtered[1], channels[1]!, `${rate} Hz silent channel`);
		assert.ok(filtered[0]!.some((sample, frame) => Math.abs(sample - channels[0]![frame]! * gainMultiplier) > 0.015));
	}
	assert.deepEqual(params, untouched);
});

for (const { rate, coreRate, effectiveCutoff } of [
	{ rate: 500, coreRate: 8_000, effectiveCutoff: 2_000 },
	{ rate: 100, coreRate: 12_800, effectiveCutoff: 6_272 },
	{ rate: 19, coreRate: 9_728, effectiveCutoff: 4_766.72 },
	{ rate: 1, coreRate: 8_192, effectiveCutoff: 4_014.08 },
]) test(`Source Editor Parametric EQ retains valid ${rate} Hz stored WAV geometry and active-filter PCM`, async context => {
	const { controller, store } = await controllerSession(context);
	const sourcePcm = createFixtureSamples(64, (frame) => (frame % 23 - 11) / 32);
	const encoded = Uint8Array.from(encodeWav([sourcePcm], { sampleRate: rate, float: true }));
	await controller.actions.project.importFiles([new File([encoded], `${rate} Hz source.wav`, { type: 'audio/wav' })]);
	const clip = controller.project?.clips[0];
	assert.ok(clip?.kind === 'audio');
	const source = controller.project?.sources.find(candidate => candidate.id === clip.sourceId);
	assert.ok(source?.kind === 'audio');
	assert.equal(source.sampleRate, rate);
	assert.equal(source.frameCount, sourcePcm.length);
	const startFrame = 4;
	const endFrame = 32;
	controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame, endFrame });
	await controller.actions.effects.setSelectionType('eq');
	await controller.actions.effects.applySelection({ type: 'eq', params: { outputGain, bands: [filter] } });
	const updated = controller.project?.clips[0];
	assert.ok(updated?.kind === 'audio');
	const rendered = controller.project?.sources.find(candidate => candidate.id === updated.sourceId);
	assert.ok(rendered?.kind === 'audio');
	assert.notEqual(rendered.id, source.id);
	assert.deepEqual([rendered.sampleRate, rendered.frameCount, updated.durationFrames], [rate, source.frameCount, clip.durationFrames]);
	const wasmModule = await loadParametricEqWasmModule();
	const [reference] = await processParametricEqChannelsWasm([sourcePcm], coreRate, {
		outputGain, bands: [{ ...filter, frequency: effectiveCutoff }],
	}, { wasmModule });
	assert.ok(reference);
	const chunk = await store.readSourceChunk(rendered.storageKey, 0);
	assertPcmSamplesEqual(chunk?.channels[0], Float32Array.from(sourcePcm, (sample, frame) => (
		frame >= startFrame && frame < endFrame ? reference[frame]! : sample
	)));
});
