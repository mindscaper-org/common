/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { applyAudacityClickRemoval } from '../src/common/editor/audacity-effects/spectral.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { assertPcmSamplesEqual } from './helpers/assert-pcm-samples.ts';
import { createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { MockAudioContext } from './helpers/mock-audio-context.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const request = { type: 'audacity-click-removal', params: { threshold: 200, maximumWidth: 20 } };

async function openSource(context: TestContext, samples: Float32Array, sampleRate: number) {
	const audio = new MockAudioContext();
	const previews: AudioBuffer[] = [];
	Object.assign(audio, { createBufferSource: () => ({
		buffer: null as AudioBuffer | null,
		onended: null,
		connect() {},
		disconnect() {},
		stop() {},
		start() {
			assert.ok(this.buffer);
			previews.push(this.buffer);
		},
	}) });
	const engine = { ...createMemoryEngine(), getAudioContext: async () => audio, getPlaybackDestination: () => audio.destination };
	type Options = NonNullable<Parameters<typeof controllerSession>[1]>;
	const { controller, store } = await controllerSession(context, { engine: engine as unknown as Options['engine'] });
	const bytes = Uint8Array.from(encodeWav([samples], { sampleRate, float: true }));
	await controller.actions.project.importFiles([new File([bytes], 'Click fixture.wav', { type: 'audio/wav' })]);
	const clip = controller.project?.clips[0];
	const source = controller.project?.sources.find((item) => item.id === clip?.sourceId);
	assert.ok(clip?.kind === 'audio' && source?.kind === 'audio');
	assert.equal(source.frameCount, samples.length);
	assert.equal(source.sampleRate, sampleRate);
	return { controller, store, clip, source, previews };
}

for (const fixture of [
	{ name: 'within the source', sampleRate: 48_000, frameCount: 8192, startFrame: 4490, endFrame: 4510, click: 4500, contextStart: 0 },
	{ name: 'at the source start', sampleRate: 48_000, frameCount: 12_288, startFrame: 0, endFrame: 1800, click: 1500, contextStart: 0 },
	{ name: 'at the source end', sampleRate: 4_000, frameCount: 12_288, startFrame: 8300, endFrame: 12_288, click: 8596, contextStart: 4096 },
]) test(`short Source Editor Click Removal previews and applies only selected PCM ${fixture.name}`, async (context) => {
	const { sampleRate, frameCount, startFrame, endFrame, click, contextStart } = fixture;
	const original = new Float32Array(frameCount).fill(0.01);
	original[click] = 1;
	original[click + 1] = -0.8;
	const { controller, store, clip, source, previews } = await openSource(context, original, sampleRate);
	const selected = { clipId: clip.id, startFrame, endFrame };
	controller.actions.effects.setSourceSelection(selected);
	await controller.actions.effects.setSelectionType(request.type);

	const nativeWindow = original.slice(contextStart, contextStart + 8192);
	const repairedWindow = applyAudacityClickRemoval([nativeWindow], sampleRate, request.params)[0]!;
	const repairedSelection = repairedWindow.slice(startFrame - contextStart, endFrame - contextStart);
	assert.ok(Math.abs(repairedSelection[click - startFrame]! - 0.01) < 1e-6);
	assert.ok(Math.abs(repairedSelection[click + 1 - startFrame]! - 0.01) < 1e-6);

	assert.equal(await controller.actions.effects.previewSelection(request), true);
	assert.equal(previews.length, 1);
	assert.equal(previews[0]!.sampleRate, sampleRate);
	assertPcmSamplesEqual(previews[0]!.getChannelData(0), repairedSelection, 'audition');
	assert.equal(controller.project?.clips[0]?.sourceId, source.id);
	controller.actions.effects.cancelPreview();

	await controller.actions.effects.applySelection(request);
	const result = controller.project?.sources.find((item) => item.id === controller.project?.clips[0]?.sourceId);
	assert.ok(result?.kind === 'audio');
	assert.notEqual(result.id, source.id);
	assert.equal(result.frameCount, original.length);
	assert.equal(result.sampleRate, sampleRate);
	assert.deepEqual(controller.actions.effects.readSourceSelection(), selected);
	const chunk = await store.readSourceChunk(result.storageKey, 0);
	const expected = original.slice();
	expected.set(repairedSelection, startFrame);
	assertPcmSamplesEqual(chunk?.channels[0], expected, 'persisted source');
});

test('Click Removal retains its guard when the whole source is too short to supply real context', async (context) => {
	const { controller, clip, source, previews } = await openSource(context, new Float32Array(4096).fill(0.02), 48_000);
	controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame: 1400, endFrame: 1500 });
	await controller.actions.effects.setSelectionType(request.type);
	const error = { message: 'Click Removal requires more than 4096 samples.' };
	await assert.rejects(() => controller.actions.effects.previewSelection(request), error);
	await assert.rejects(() => controller.actions.effects.applySelection(request), error);
	assert.equal(previews.length, 0);
	assert.equal(controller.project?.clips[0]?.sourceId, source.id);
});
