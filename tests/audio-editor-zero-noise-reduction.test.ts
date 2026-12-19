/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAudacityNoiseReduction } from '../src/common/editor/audacity-effects/spectral.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { audioBuffer, storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';

const type = 'audacity-noise-reduction';
const frameCount = 65_551;

for (const mode of ['reduce', 'residue'] as const) test(`Noise Reduction Preview and Apply at 0 dB deliver ${mode} without a profile`, async context => {
	const engine = createMemoryEngine();
	const contextPort = await engine.getAudioContext();
	const preview = { buffer: null as ReturnType<typeof contextPort.createBuffer> | null, connect() {}, disconnect() {}, start() {}, stop() {} };
	const playback = { ...engine, getPlaybackDestination: () => ({}),
		async getAudioContext() { return { ...contextPort, createBufferSource: () => preview }; } };
	type Options = NonNullable<Parameters<typeof controllerSession>[1]>;
	type RenderSnapshot = (_project: unknown, range: { startFrame: number; endFrame: number }) => Promise<ReturnType<typeof audioBuffer>>;
	let input: Float32Array = new Float32Array(0);
	const options: Options & { renderSnapshot: RenderSnapshot } = {
		engine: playback as unknown as Options['engine'],
		renderSnapshot: async (_project, range) => audioBuffer([input.slice(range.startFrame, range.endFrame)], 48000),
	};
	const { controller, store } = await controllerSession(context, options);
	await controller.actions.generators.generate('tone', { amplitude: .4, durationSeconds: 1.5, frequency: 440 });
	const before = controller.getSnapshot();
	const original = clipboardProject(controller.project).clips[0];
	const trackId = before.selectedTrackId;
	assert.ok(original?.kind === 'audio' && trackId);
	input = (await storedChannel(store, original.sourceId, 0)).slice(0, frameCount);
	assert.ok(input.some(value => value !== 0));
	controller.actions.timeline.setSelection(0, frameCount, { trackIds: [trackId] });
	const request = { type, params: { reductionDb: 0, output: mode } };
	const expected = mode === 'reduce' ? input : new Float32Array(frameCount);
	assert.equal(await controller.actions.effects.previewSelection(request), true);
	assert.deepEqual(preview.buffer?.getChannelData(0), expected);
	controller.actions.effects.cancelPreview();
	await controller.actions.effects.applySelection(request);
	const after = controller.getSnapshot();
	const result = clipboardProject(controller.project).clips.find(clip => clip.kind === 'audio' && clip.timelineStartFrame === 0);
	assert.ok(result?.kind === 'audio');
	assert.equal(result.durationFrames, frameCount);
	assert.equal(after.effects?.noiseProfileReady, false);
	assert.deepEqual(await storedChannel(store, result.sourceId, 0), expected);
	controller.actions.edit.undo();
	assert.equal(clipboardProject(controller.project).clips[0]?.sourceId, original.sourceId);
	await assert.rejects(controller.actions.effects.applySelection({ type, params: { reductionDb: 6, output: mode } }), /capture a noise profile/i);
});

test('zero-strength DSP retains channel count, sample geometry and signed samples without a noise profile', () => {
	const input = [Float32Array.of(0, -0, .2, -.75), Float32Array.of(-.25, 0, .75, .2)];
	const reduced = applyAudacityNoiseReduction(input, 48_000, { reductionDb: 0, output: 'reduce' }, undefined);
	assert.deepEqual(reduced, input);
	assert.notEqual(reduced[0], input[0]);
	assert.deepEqual(applyAudacityNoiseReduction(input, 48_000, { reductionDb: 0, output: 'residue' }, undefined), [new Float32Array(4), new Float32Array(4)]);
});
