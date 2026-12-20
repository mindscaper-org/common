/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEffect } from '../src/common/editor/effects.js';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { readWavePcm } from './helpers/read-wave-pcm.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000;
const endFrame = 9_600;
const startFrame = 4_800;
const range = { startFrame, endFrame };
const stereo = [new Float32Array(endFrame).fill(.125), new Float32Array(endFrame).fill(.375)];

async function openExportFixture(context: TestContext, options: Readonly<{
	realtime?: boolean; retimed?: boolean; withHistory?: boolean; missingBeforeSelection?: boolean;
}> = {}) {
	const native = createNodeWebAudioEngineFactory(context);
	let forceRealtime = Boolean(options.realtime);
	let streamed = 0;
	const { controller, store } = await controllerSession(context, {
		engine: native.createEngine(),
		engineFactory(settings) {
			const engine = native.createEngine(settings);
			if (options.realtime) {
				const renderMix = engine.renderMix.bind(engine);
				context.mock.method(engine, 'renderMix', async (...args: Parameters<typeof renderMix>) => {
					if (forceRealtime) {
						forceRealtime = false;
						throw new Error('The one-shot offline renderer is unavailable.');
					}
					return renderMix(...args);
				});
				const renderRealtime = engine.renderMixRealtime.bind(engine);
				context.mock.method(engine, 'renderMixRealtime', async (...args: Parameters<typeof renderRealtime>) => {
					streamed += 1;
					// Run the native clock and capture worklet without requiring a system audio device.
					const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')!;
					class SilentAudioContext extends AudioContext {
						constructor(settings: AudioContextOptions = {}) {
							const silent = { ...settings, sinkId: { type: 'none' } };
							super(silent);
							const addModule = this.audioWorklet.addModule.bind(this.audioWorklet);
							this.audioWorklet.addModule = (url: string | URL, options) => addModule(
								url instanceof URL && url.protocol === 'file:' ? fileURLToPath(url) : String(url), options);
						}
					}
					Object.defineProperty(globalThis, 'AudioContext', { ...descriptor, value: SilentAudioContext });
					try { return await renderRealtime(...args); }
					catch (error) { context.diagnostic(String(error)); throw error; }
					finally { Object.defineProperty(globalThis, 'AudioContext', descriptor); }
				});
			}
			return engine;
		},
	});
	const missingDuration = options.missingBeforeSelection ? 1_200 : endFrame;
	const missingSourceFrames = options.retimed ? missingDuration / 2 : missingDuration;
	const project = createSoundscaperProject({ id: 'scoped-export', sampleRate,
		sources: [{ id: 'programme', storageKey: 'programme', sampleRate, channelCount: 2, frameCount: endFrame },
			{ id: 'offline', storageKey: 'offline', sampleRate, channelCount: 2, frameCount: missingSourceFrames,
				opaqueExtensions: { 'soundscaper.interchange': { format: 'sesx', mediaId: 'offline', offline: true } } }],
		clips: [{ id: 'programme-cut', sourceId: 'programme', durationFrames: endFrame, sourceDurationFrames: endFrame },
			{ id: 'offline-cut', sourceId: 'offline', timelineStartFrame: options.missingBeforeSelection ? 0 : endFrame,
				durationFrames: missingDuration, sourceDurationFrames: missingSourceFrames, speedRatio: options.retimed ? .5 : 1 }],
		tracks: [{ id: 'voice', name: 'Programme', clipIds: ['programme-cut'], ...(options.withHistory ? { effectsActive: true,
			effects: [createEffect('delay', { params: { time: .05, feedback: .5, mix: 1 } })] } : {}) },
		{ id: 'later', name: 'Offline', clipIds: ['offline-cut'] }],
		...(options.withHistory ? { master: { effectsActive: true, effects: [createEffect('limiter', {
			params: { ceiling: -24, lookahead: .01, release: .1 },
		})] } } : {}),
	});
	const source = project.sources[0];
	assert.ok(source?.kind === 'audio');
	const writer = await store.beginSourceWrite(source.storageKey, source);
	const pcm = options.withHistory ? stereo.map(channel => {
		const earlier = channel.slice(); earlier.fill(0, startFrame); return earlier;
	}) : stereo;
	await writer.write(pcm);
	await writer.commit();
	await store.saveProject(project);
	await controller.actions.project.open(project);
	assert.deepEqual(controller.getSnapshot().missingSourceIds, ['offline']);
	async function request(selection = range): Promise<unknown> {
		return controller.actions.export.start({ format: 'wav', mode: 'mix', range: selection, sampleRate,
			sampleFormat: 'float32', channelMapping: 'preserve', dither: 'none', includeTail: false });
	}
	return { request, streamed: () => streamed };
}

async function readExportedPcm(result: unknown) {
	assert.ok(result && typeof result === 'object' && 'url' in result && typeof result.url === 'string');
	const response = await fetch(result.url);
	assert.ok(response.ok);
	const { channels, sampleRate: rate } = readWavePcm(new Uint8Array(await response.arrayBuffer()));
	assert.equal(rate, sampleRate);
	return channels;
}

for (const realtime of [false, true]) test(`a later retimed offline clip leaves exact ${realtime ? 'realtime fallback' : 'offline'} selection PCM`, async context => {
	const { request, streamed } = await openExportFixture(context, { realtime, retimed: true });
	assert.deepEqual(await readExportedPcm(await request()), stereo.map(channel => channel.slice(startFrame)));
	assert.equal(streamed(), Number(realtime));
	await assert.rejects(request({ startFrame, endFrame: endFrame + 1 }), /sources are missing/u);
});

test('scoped cache preparation preserves native delay history and master lookahead', async context => {
	let expected: Float32Array[] | undefined;
	await context.test('unity-rate offline control', async child => {
		const { request } = await openExportFixture(child, { withHistory: true });
		expected = await readExportedPcm(await request());
		assert.ok(expected[0]?.subarray(0, 1_200).some(sample => Math.abs(sample) > .005));
		const rightPeak = expected[1]?.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0) ?? 0;
		assert.ok(rightPeak > .02 && rightPeak < .08, `The master limiter must attenuate the delayed input, got ${rightPeak}`);
	});
	await context.test('retimed offline clip beginning at the endpoint', async child => {
		const { request } = await openExportFixture(child, { withHistory: true, retimed: true });
		assert.deepEqual(await readExportedPcm(await request()), expected);
	});
});

test('a required missing clip before the selection is retained for effect pre-roll', async context => {
	const { request } = await openExportFixture(context, { withHistory: true, retimed: true, missingBeforeSelection: true });
	await assert.rejects(request(), /sources are missing/u);
});
