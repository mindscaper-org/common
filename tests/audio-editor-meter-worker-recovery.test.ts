/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { analyzeAudioChannels } from '../src/common/editor/analysis.js';
import { analyzeChannelsInWorker } from '../src/common/editor/controller/source/waveform-analysis.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000;
const frameCount = 4_096;
const copy = { audioAnalysisWorkerFailed: 'Analysis worker unavailable', audioAnalysisFailed: 'Analysis failed' };

async function openAnalysisProject(context: TestContext, id: string, native: ReturnType<typeof createNodeWebAudioEngineFactory>) {
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const project = createSoundscaperProject({ id, sampleRate, masterChannels: 1,
		sources: [{ id: 'recording', storageKey: 'recording', sampleRate, channelCount: 1, frameCount }],
		clips: [{ id: 'cut', sourceId: 'recording', timelineStartFrame: 0, durationFrames: frameCount, sourceDurationFrames: frameCount }],
		tracks: [{ id: 'track', name: 'Selected recording', clipIds: ['cut'] }],
	});
	const source = project.sources[0];
	assert.ok(source?.kind === 'audio');
	const pcm = Float32Array.from({ length: frameCount }, (_, frame) => .5 * Math.sin(2 * Math.PI * 750 * frame / sampleRate));
	pcm.fill(1.25, 3_000, 3_010);
	const writer = await store.beginSourceWrite(source.storageKey, source);
	await writer.write([pcm]);
	await writer.commit();
	await store.saveProject(project);
	await controller.actions.project.open(project);
	assert.deepEqual(controller.getSnapshot().missingSourceIds, []);
	controller.actions.timeline.setExactSelection(0, frameCount, { trackIds: [] });
	return controller;
}

for (const mode of ['levels', 'contrast'] as const) test(`regular ${mode} can analyze verified audio if its worker cannot start`, async context => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
	context.after(() => {
		if (previous) Object.defineProperty(globalThis, 'Worker', previous);
		else Reflect.deleteProperty(globalThis, 'Worker');
	});
	Reflect.deleteProperty(globalThis, 'Worker');
	const native = createNodeWebAudioEngineFactory(context);
	const control = await openAnalysisProject(context, `control-${mode}`, native);
	const subject = await openAnalysisProject(context, `subject-${mode}`, native);
	const analyze = (controller: typeof control) => {
		const analysis = controller.actions.analysis;
		if (mode === 'levels') return analysis.run('master');
		return analysis.contrast('foreground', 'master');
	};
	const expected = await analyze(control);
	assert.ok(expected);
	const attempts: string[] = [];
	class UnavailableWorker {
		constructor(url: URL) {
			attempts.push(url.pathname);
			throw new DOMException('Analysis worker could not load', 'NetworkError');
		}
	}
	Object.defineProperty(globalThis, 'Worker', { configurable: true, value: UnavailableWorker });
	const actual = await analyze(subject);
	assert.ok(attempts.some(path => /analysis-worker\.js$/u.test(path)));
	assert.deepEqual(actual, expected);
});

for (const failure of ['messageerror', 'processor error', 'cancel during recovery', 'incomplete result'] as const) test(`meter worker ${failure} preserves the correct outcome`, async context => {
	const controller = new AbortController();
	const reason = new DOMException('Another selection owns the analysis.', 'AbortError');
	let terminated = 0;
	let sent = 0;
	class ProbeWorker {
		onmessage: ((event: { data: unknown }) => void) | null = null;
		onmessageerror: (() => void) | null = null;
		postMessage(message: { type: string }): void {
			if (message.type === 'start') this.onmessage?.({ data: { type: 'ready' } });
			else if (message.type === 'finish') this.onmessage?.({ data: { type: 'result', result: {} } });
			else if (++sent === 2 && failure !== 'incomplete result') {
				if (failure === 'processor error') this.onmessage?.({ data: { type: 'error', message: 'The worker refused its PCM.' } });
				else {
					this.onmessageerror?.();
					if (failure === 'cancel during recovery') setTimeout(() => { controller.abort(reason); }, 0);
				}
			} else this.onmessage?.({ data: { type: 'ack' } });
		}
		terminate(): void { terminated++; }
	}
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
	Object.defineProperty(globalThis, 'Worker', { configurable: true, value: ProbeWorker });
	context.after(() => {
		if (previous) Object.defineProperty(globalThis, 'Worker', previous);
		else Reflect.deleteProperty(globalThis, 'Worker');
	});
	const channels = [new Float32Array(24_576).fill(.25), new Float32Array(24_576).fill(-.5)];
	channels[0]![10_000] = 1.25;
	const original = channels.map(channel => channel.slice());
	const options = { channelWeights: [1, .5] };
	const reading = analyzeChannelsInWorker(channels, sampleRate, copy, 8_192, controller.signal, options);
	if (failure === 'processor error') await assert.rejects(reading, /worker refused its PCM/u);
	else if (failure === 'cancel during recovery') await assert.rejects(reading, error => error === reason);
	else assert.deepEqual(await reading, analyzeAudioChannels(original, sampleRate, options));
	assert.equal(sent, failure === 'incomplete result' ? 3 : 2);
	assert.equal(terminated, 1);
	assert.deepEqual(channels, original);
});
