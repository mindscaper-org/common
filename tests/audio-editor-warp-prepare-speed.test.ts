/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { applyAudacityEffectAsync } from '../src/common/editor/audacity-effects/index.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createFixtureArray, createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;

test('stock pitch-preserving speed plays a nonidentity warp without realtime acceleration', async context => {
	const wasmUrl = new URL('../src/common/editor/staffpad/staffpad.wasm', import.meta.url);
	const fetchAsset = globalThis.fetch;
	context.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, options?: RequestInit) => (
		input instanceof URL && input.href === wasmUrl.href
			? new Response(Uint8Array.from(await readFile(wasmUrl))) : fetchAsset(input, options)
	));
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine({ audioWarpRealtimeAcceleration: false });
	const { controller } = await controllerSession(context, { engine,
		engineFactory: options => native.createEngine({ ...options, audioWarpRealtimeAcceleration: false }) });
	const input = createFixtureSamples(sampleRate, (i) => (i < sampleRate / 2 ? .14 : .41)
		* Math.sin(2 * Math.PI * 440 * i / sampleRate));
	const file = new File([Uint8Array.from(encodeWav([input], { sampleRate, float: true }))], 'Speed warp.wav', { type: 'audio/wav' });
	await controller.actions.project.importFiles([file], { destination: 'timeline' });
	const [clip] = clipboardProject(controller.project).clips;
	assert.ok(clip?.kind === 'audio');
	controller.actions.timeline.selectClip(clip.id);
	await controller.actions.audioWarp.createIdentityMap();
	await controller.actions.audioWarp.addMarker({ outer: 24_000, source: 36_000 });
	const authored = clipboardProject(controller.project).clips[0];
	assert.ok(authored?.kind === 'audio' && authored.warpMap);
	assert.equal(engine.getAudioWarpRenderStatus().path, 'exact-offline');
	const render = await engine.renderMix({ startFrame: 0, endFrame: sampleRate });
	assert.ok('getChannelData' in render);
	const signal = render.getChannelData(0);
	const rms = (frames: Float32Array) => Math.sqrt(frames.reduce((sum, value) => sum + value ** 2, 0) / frames.length);
	assert.ok(rms(signal.subarray(19_000, 20_000)) > .2, 'the loud segment has moved before its original source-clock boundary');
	const expected = await applyAudacityEffectAsync('audacity-change-tempo',
		createFixtureArray(render.numberOfChannels, (channel) => render.getChannelData(channel)), sampleRate, { tempoPercent: 100 });
	await controller.actions.preferences.update({ playback: { playAtSpeedMode: 'staffpad' } });
	const clock = await engine.getAudioContext();
	assert.ok(clock instanceof AudioContext);
	const starts: Array<{ buffer: AudioBuffer; offset: number; nativeRate: number }> = [];
	const createSource = clock.createBufferSource.bind(clock);
	context.mock.method(clock, 'createBufferSource', () => {
		const source = createSource();
		const start = source.start.bind(source);
		context.mock.method(source, 'start', (when = 0, offset = 0, duration?: number) => {
			if (source.buffer) starts.push({ buffer: source.buffer, offset, nativeRate: source.playbackRate.value });
			if (duration === undefined) start(when, offset); else start(when, offset, duration);
		});
		return source;
	});
	controller.actions.transport.seek(4_800);
	try {
		assert.equal(await controller.actions.transport.playAtSpeed(2), true);
		const { playbackRate, playbackMode, playbackStartFrame } = engine.getState();
		assert.equal(playbackMode, 'staffpad');
		assert.equal(playbackRate, 2);
		assert.equal(playbackStartFrame, 4_800);
		const started = starts.at(-1);
		assert.ok(started);
		assert.equal(started.offset, .05);
		assert.equal(started.buffer.length, 24_000);
		assert.equal(started.buffer.sampleRate, sampleRate);
		assert.equal(started.nativeRate, 1);
		for (let channel = 0; channel < started.buffer.numberOfChannels; channel += 1) {
			assert.deepEqual(started.buffer.getChannelData(channel), expected[channel], 'the entire exact Warp mix goes through tempo processing');
		}
		const listened = started.buffer.getChannelData(0);
		const tone = listened.subarray(16_000, 20_000);
		assert.ok(rms(tone) > .1, 'the prepared Warp mix is audible');
		const rising = (samples: Float32Array) => samples.reduce((sum, value, index) => sum
			+ Number(index > 0 && value > 0 && samples[index - 1]! <= 0), 0);
		const warpedTone = signal.subarray(32_000, 36_000);
		assert.ok(Math.abs(rising(tone) - rising(warpedTone)) <= 2, 'tempo preserves the pitch of the authored Warp mix');
		assert.deepEqual(clipboardProject(controller.project).clips[0], authored);
	} finally { await controller.actions.transport.stop(); }
});
