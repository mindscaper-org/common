/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { generateStoredWaveformPeaks, generateStoredWaveformPeaksFallback } from '../src/common/editor/controller/source/waveform-analysis.ts';
import { deferred } from './helpers/async-test-control.ts';

const source = { id: 'source', frameCount: 4, channelCount: 1 };
const copy = { audioAnalysisWorkerFailed: 'worker failed', audioAnalysisFailed: 'analysis failed' };

test('stored waveform fallback yields for UI cancellation and stops before pulling later chunks', async () => {
	const controller = new AbortController();
	const events: string[] = [];
	const progress: number[] = [];
	await assert.rejects(generateStoredWaveformPeaksFallback({ async *readSourceChunks() {
		try {
			events.push('first');
			yield { channels: [Float32Array.of(0, 1)], frames: 2 };
			events.push('second');
			yield { channels: [Float32Array.of(1, 0)], frames: 2 };
		} finally { events.push('closed'); }
	} }, source, { signal: controller.signal, onProgress(value) {
		progress.push(value);
		setTimeout(() => { controller.abort(); }, 0);
	} }), { name: 'AbortError' });
	assert.deepEqual(events, ['first', 'closed']);
	assert.deepEqual(progress, [0.5]);
});

test('stored waveform worker cancellation terminates an outstanding analysis ack', { timeout: 1000 }, async () => {
	const previous = globalThis.Worker;
	const started = deferred<void>();
	let terminated = 0;
	let pulled = 0;
	class FakeWorker {
		onmessage: ((event: { data: unknown }) => void) | null = null;
		onerror = null;
		onmessageerror = null;
		postMessage(message: { type: string }) {
			if (message.type === 'start') queueMicrotask(() => { this.onmessage?.({ data: { type: 'ready' } }); });
			if (message.type === 'chunk') started.resolve();
		}
		terminate() { terminated++; }
	}
	globalThis.Worker = FakeWorker as unknown as typeof Worker;
	try {
		const controller = new AbortController();
		const pending = generateStoredWaveformPeaks({ async *readSourceChunks() {
			pulled++; yield { channels: [new Float32Array(32_768)], frames: 32_768 };
			pulled++; yield { channels: [new Float32Array(32_768)], frames: 32_768 };
		} }, { ...source, frameCount: 65_536 }, copy, { signal: controller.signal });
		const rejected = assert.rejects(pending, { name: 'AbortError' });
		await started.promise;
		controller.abort();
		await rejected;
		assert.equal(terminated, 1);
		assert.equal(pulled, 1);
	} finally { globalThis.Worker = previous; }
});

test('stored waveform progress follows processed chunks and preserves exact geometry', async () => {
	const progress: number[] = [];
	const peaks = await generateStoredWaveformPeaksFallback({ async *readSourceChunks() {
		yield { channels: [Float32Array.of(0, 1)], frames: 2 };
		yield { channels: [Float32Array.of(1, 0)], frames: 2 };
	} }, source, { onProgress(value) { progress.push(value); } });
	assert.deepEqual(progress, [0.5, 1]);
	assert.equal(peaks.channelCount, 1);
});

test('a late waveform worker failure rereads the immutable PCM without rewinding progress', async context => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
	let chunksSent = 0;
	let terminated = 0;
	class WorkerProbe {
		onmessage: ((event: { data: unknown }) => void) | null = null;
		postMessage(message: { type: string }): void {
			if (message.type === 'chunk' && ++chunksSent === 2) throw new DOMException('Cannot send waveform packet', 'DataCloneError');
			this.onmessage?.({ data: { type: message.type === 'start' ? 'ready' : 'ack' } });
		}
		terminate(): void { terminated++; }
	}
	Object.defineProperty(globalThis, 'Worker', { configurable: true, value: WorkerProbe });
	context.after(() => {
		if (previous) Object.defineProperty(globalThis, 'Worker', previous);
		else Reflect.deleteProperty(globalThis, 'Worker');
	});
	const progress: number[] = [];
	const chunks = [new Float32Array(16_384).fill(-.25), new Float32Array(16_384).fill(.5)];
	let reads = 0;
	let closes = 0;
	const store = { async *readSourceChunks() {
		reads++;
		try { for (const pcm of chunks) yield { channels: [pcm], frames: pcm.length }; }
		finally { closes++; }
	} };
	const parameters = { ...source, frameCount: 32_768 };
	const actual = await generateStoredWaveformPeaks(store, parameters, copy, { onProgress: value => { progress.push(value); } });
	assert.equal(terminated, 1);
	assert.equal(reads, 2);
	assert.equal(closes, 2);
	assert.deepEqual(progress, [0.5, 1]);
	assert.deepEqual(actual, await generateStoredWaveformPeaksFallback(store, parameters));
	assert.equal(chunks[0]?.[0], -.25);
	assert.equal(chunks[1]?.[0], .5);

	const unavailable = new Error('Stored recording body is unavailable');
	let failedReads = 0;
	await assert.rejects(generateStoredWaveformPeaks({ async *readSourceChunks() {
		failedReads++;
		yield await Promise.reject(unavailable);
	} }, parameters, copy), error => error === unavailable);
	assert.equal(failedReads, 1, 'a storage failure is not retried as a worker failure');
	assert.equal(terminated, 2);
});
