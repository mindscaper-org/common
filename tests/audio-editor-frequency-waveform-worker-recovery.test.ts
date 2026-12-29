/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { generateFrequencyWaveformAnalysisWithFft, generateFrequencyWaveformWindowWithFft } from '../src/common/editor/frequency-waveform-analysis.ts';
import { generateFrequencyWaveformWindowInWorker, generateStoredFrequencyWaveformAnalysis } from '../src/common/editor/frequency-waveform-worker-client.ts';
import type { FrequencyWaveformWorkerRequest, FrequencyWaveformWorkerResponse } from '../src/common/editor/frequency-waveform-worker-protocol.ts';
import { fft, initializePffft } from '../src/common/editor/pffft.js';
import { captureTestProperty } from './helpers/test-property-override.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

await initializePffft();

const SAMPLE_RATE = 48_000;
const CROSSOVERS = Object.freeze({ lowMidHz: 250, midHighHz: 4_000 });

test('an unreadable window reply recovers the exact visible waveform without detaching its input', async (t) => {
	const channels = [tone(1_500, 2_048, 0.6)];
	const options = { crossovers: CROSSOVERS, sourceStartFrame: 5_000, visibleStartOffset: 512, visibleFrameCount: 64 };
	const expected = generateFrequencyWaveformWindowWithFft(channels, SAMPLE_RATE, options, fft);
	const terminated = installFailingFrequencyWorker(t, (worker, request) => {
		assert.equal(request.type, 'window');
		if (request.type === 'window') structuredClone(request, { transfer: [...request.channels] });
		queueMicrotask(() => worker.onmessageerror?.(new MessageEvent('messageerror')));
	});
	assert.deepEqual(await generateFrequencyWaveformWindowInWorker(channels, SAMPLE_RATE, options), expected);
	assert.equal(channels[0]!.length, 2_048);
	assert.equal(terminated(), 1);
});

test('a failed stored waveform worker reopens the source from frame zero and keeps progress monotonic', async (t) => {
	const pcm = tone(4_800, 5_000, 0.6);
	const expected = generateFrequencyWaveformAnalysisWithFft([pcm], SAMPLE_RATE, { crossovers: CROSSOVERS }, fft);
	let chunks = 0;
	const terminated = installFailingFrequencyWorker(t, (worker, request) => {
		queueMicrotask(() => {
			if (request.type === 'start') worker.reply({ type: 'ready' });
			else if (request.type === 'chunk' && chunks++ === 0) worker.reply({ type: 'ack' });
			else worker.onmessageerror?.(new MessageEvent('messageerror'));
		});
	});
	let reads = 0;
	let closedReads = 0;
	const progress: number[] = [];
	const result = await generateStoredFrequencyWaveformAnalysis({
		async *readSourceChunks() {
			reads += 1;
			try {
				yield { channels: [pcm.subarray(0, 1_000)], frames: 1_000 };
				yield { channels: [pcm.subarray(1_000, 2_000)], frames: 1_000 };
				yield { channels: [pcm.subarray(2_000)], frames: 3_000 };
			} finally { closedReads += 1; }
		},
	}, { id: 'stored', frameCount: pcm.length, channelCount: 1, sampleRate: SAMPLE_RATE }, {
		crossovers: CROSSOVERS, onProgress: value => { progress.push(value); },
	});
	assert.deepEqual(result, expected);
	assert.deepEqual(progress, [0.2, 0.4, 1]);
	assert.equal(reads, 2);
	assert.equal(closedReads, 2);
	assert.equal(terminated(), 1);
});

test('a synchronous waveform-worker send failure settles its timer and uses the same analyzer locally', async (t) => {
	const channels = [tone(220, 2_048, 0.6)];
	const expected = generateFrequencyWaveformAnalysisWithFft(channels, SAMPLE_RATE, {}, fft);
	const terminated = installFailingFrequencyWorker(t, () => { throw new DOMException('Worker closed.', 'InvalidStateError'); });
	const actual = await generateStoredFrequencyWaveformAnalysis({
		async *readSourceChunks() { yield { channels, frames: 2_048 }; },
	}, { id: 'stored', frameCount: 2_048, channelCount: channels.length, sampleRate: SAMPLE_RATE });
	assert.deepEqual(actual, expected);
	assert.equal(terminated(), 1);
});

test('a timed-out frequency waveform worker falls back for the requested window', async (t) => {
	const channels = [tone(220, 2_048, 0.6)];
	const options = { sourceStartFrame: 1_000, visibleStartOffset: 384, visibleFrameCount: 128 };
	const expected = generateFrequencyWaveformWindowWithFft(channels, SAMPLE_RATE, options, fft);
	const terminated = installFailingFrequencyWorker(t, () => undefined);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const pending = generateFrequencyWaveformWindowInWorker(channels, SAMPLE_RATE, options);
	t.mock.timers.tick(120_000);
	assert.deepEqual(await pending, expected);
	assert.equal(terminated(), 1);
});

test('cancellation and a reported frequency analyzer error still settle without reopening PCM', async (t) => {
	const controller = new AbortController();
	const reason = new Error('waveform viewport superseded');
	const terminated = installFailingFrequencyWorker(t, (worker, request) => {
		assert.equal(request.type, 'start');
		queueMicrotask(() => {
			worker.reply({ type: 'error', message: 'invalid analysis metadata' });
		});
	});
	let reads = 0;
	const store = { async *readSourceChunks() {
		reads += 1;
		yield { channels: [Float32Array.of(1)], frames: 1 };
	} };
	const source = { id: 'stored', frameCount: 1, channelCount: 1, sampleRate: SAMPLE_RATE };
	await assert.rejects(generateStoredFrequencyWaveformAnalysis(store, source), /invalid analysis metadata/u);
	const pending = generateStoredFrequencyWaveformAnalysis(store, source, { signal: controller.signal });
	controller.abort(reason);
	await assert.rejects(pending, error => error === reason);
	assert.equal(reads, 0);
	assert.equal(terminated(), 2);
});

function tone(frequency: number, frameCount: number, amplitude: number, phase = 0): Float32Array {
	return createFixtureSamples(frameCount, (frame) => (
		amplitude * Math.sin(2 * Math.PI * frequency * frame / SAMPLE_RATE + phase)
	));
}

interface FrequencyWorkerFailurePort {
	onmessageerror: ((event: MessageEvent) => void) | null;
	reply(message: FrequencyWaveformWorkerResponse): void;
}

function installFailingFrequencyWorker(
	t: import('node:test').TestContext,
	post: (worker: FrequencyWorkerFailurePort, request: FrequencyWaveformWorkerRequest) => void,
): () => number {
	const restoreWorker = captureTestProperty(globalThis, 'Worker');
	let terminated = 0;
	class FailingWorker {
		onmessage: ((event: MessageEvent<FrequencyWaveformWorkerResponse>) => void) | null = null;
		onmessageerror: ((event: MessageEvent) => void) | null = null;
		postMessage(request: FrequencyWaveformWorkerRequest): void { post(this, request); }
		reply(message: FrequencyWaveformWorkerResponse): void { this.onmessage?.(new MessageEvent('message', { data: message })); }
		terminate(): void { terminated += 1; }
	}
	Object.defineProperty(globalThis, 'Worker', { configurable: true, value: FailingWorker });
	t.after(restoreWorker);
	return () => terminated;
}
