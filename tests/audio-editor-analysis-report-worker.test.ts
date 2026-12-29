/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateAudioAnalysisReportInWorker } from '../src/common/editor/audio-analysis-report-worker-client.ts';
import { calculateAudioAnalysisReport, executeAudioAnalysisReportRequest, type AudioAnalysisReportRequest } from '../src/common/editor/audio-analysis-report-worker-runtime.ts';
import type { OneShotWorkerPort } from '../src/common/editor/one-shot-worker-task.ts';
import { createFixtureArray, createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

type Listener = Parameters<OneShotWorkerPort['addEventListener']>[1];
class Worker implements OneShotWorkerPort {
	readonly listeners = new Map<string, Set<Listener>>();
	terminated = false;
	stalled = false;
	addEventListener(type: string, listener: Listener): void {
		const listeners = this.listeners.get(type) ?? new Set(); listeners.add(listener); this.listeners.set(type, listeners);
	}
	removeEventListener(type: string, listener: Listener): void { this.listeners.get(type)?.delete(listener); }
	postMessage(message: unknown, transfer: readonly Transferable[] = []): void {
		if (this.stalled) return;
		const request = structuredClone(message, { transfer: [...transfer] });
		queueMicrotask(() => {
			const response = structuredClone(executeAudioAnalysisReportRequest(request));
			for (const listener of this.listeners.get('message') ?? []) listener({ data: response });
		});
	}
	terminate(): void { this.terminated = true; }
}

for (const kind of ['spectrum', 'clipping', 'loudness'] as const) {
	test(`worker ${kind} reports preserve exact results and borrowed PCM`, async () => {
		const worker = new Worker();
		const channels = [createFixtureSamples(32_000, (frame) => Math.sin(frame / 5) * 1.1)];
		const request = { kind, channels, sampleRate: 8_000, scope: 'track', range: { startFrame: 500, endFrame: 32_500 },
			options: { size: 512, minimumConsecutiveSamples: 2 }, channelWeights: [1] };
		const expected = calculateAudioAnalysisReport(request);
		const actual = await calculateAudioAnalysisReportInWorker(request, { workerFactory: () => worker });
		assert.deepEqual(actual, expected);
		assert.equal(channels[0]?.length, 32_000);
		assert.equal(worker.terminated, true);
	});
}

for (const kind of ['spectrum', 'clipping', 'loudness'] as const) {
	test(`unavailable report workers preserve exact ${kind} results across local work batches`, async () => {
		const sampleRate = 48_000;
		const frameCount = 145_123;
		const first = createFixtureSamples(frameCount, (frame) => .5 * Math.sin(frame / 10));
		const second = createFixtureSamples(frameCount, (frame) => .25 * Math.sin(frame / 17));
		first.fill(1.25, 65_532, 65_542);
		second.fill(-1.5, 65_539, 65_547);
		first.fill(1, frameCount - 5);
		const channels = [first, second];
		const request = { kind, channels, sampleRate, scope: 'master', range: { startFrame: 42, endFrame: 42 + frameCount },
			options: { size: 2_048 }, channelWeights: [1, Math.SQRT2] };
		const expected = calculateAudioAnalysisReport(request);
		const result = await calculateAudioAnalysisReportInWorker(request, {
			workerFactory: () => { throw new DOMException('The report worker is unavailable.', 'NotSupportedError'); },
		});
		assert.deepEqual(result, expected);
		assert.ok(Object.isFrozen(result));
		assert.equal(channels[0]!.length, frameCount);
		assert.equal(channels[0]![65_533], 1.25);
	});
}

for (const type of ['post', 'messageerror', 'error'] as const) test(`report transport ${type} failure recovers from undetached PCM`, async () => {
	const channels = [Float32Array.of(0, 1.25, 1.25, 1.25, 0)];
	const request = { kind: 'clipping', channels, sampleRate: 48_000, scope: 'master', range: { startFrame: 50, endFrame: 55 }, options: {} } as const;
	const worker = new class extends Worker {
		override postMessage(message: unknown, transfer: readonly Transferable[]) {
			if (type === 'post') throw new DOMException('Could not send request.', 'DataCloneError');
			structuredClone(message, { transfer: [...transfer] });
			queueMicrotask(() => {
				for (const listener of this.listeners.get(type) ?? []) listener({ error: new Error('Worker connection closed.') });
			});
		}
	}();
	assert.deepEqual(await calculateAudioAnalysisReportInWorker(request, { workerFactory: () => worker }), calculateAudioAnalysisReport(request));
	assert.ok(worker.terminated);
	assert.deepEqual(channels[0], Float32Array.of(0, 1.25, 1.25, 1.25, 0));
});

test('a report worker DSP rejection remains a rejection even if local PCM could be processed', async () => {
	const request = { kind: 'clipping', channels: [new Float32Array(16)], sampleRate: 48_000, scope: 'master',
		range: { startFrame: 0, endFrame: 16 }, options: {} } satisfies AudioAnalysisReportRequest;
	const worker = new class extends Worker {
		override postMessage(message: unknown) {
			assert.ok(message && typeof message === 'object' && 'requestId' in message);
			queueMicrotask(() => {
				for (const listener of this.listeners.get('message') ?? []) listener({ data: {
					requestId: message.requestId, type: 'error', error: { name: 'RangeError', message: 'DSP rejected the request.' },
				} });
			});
		}
	}();
	await assert.rejects(calculateAudioAnalysisReportInWorker(request, { workerFactory: () => worker }), {
		name: 'RangeError', message: 'DSP rejected the request.',
	});
	assert.ok(worker.terminated);
});

for (const malformed of [{ type: 'error', error: null }, { type: 'result' }, { type: 'result', result: {} }]) {
	test(`a malformed report reply with fields ${Object.keys(malformed).join('/')} recovers from rendered PCM`, async () => {
		const request = { kind: 'spectrum', channels: [Float32Array.of(.125, -.5, .25, 0)], sampleRate: 48_000,
			scope: 'master', range: { startFrame: 0, endFrame: 4 }, options: { size: 32 } } satisfies AudioAnalysisReportRequest;
		const worker = new class extends Worker {
			override postMessage(message: unknown) {
				assert.ok(message && typeof message === 'object' && 'requestId' in message);
				queueMicrotask(() => {
					for (const listener of this.listeners.get('message') ?? []) listener({ data: { requestId: message.requestId, ...malformed } });
				});
			}
		}();
		assert.deepEqual(await calculateAudioAnalysisReportInWorker(request, { workerFactory: () => worker }), calculateAudioAnalysisReport(request));
		assert.ok(worker.terminated);
	});
}

for (const kind of ['spectrum', 'clipping', 'loudness'] as const) test(`large recovered ${kind} yields to a host task and can be cancelled`, async context => {
	const frames = 262_144;
	const channels = createFixtureArray(kind === 'loudness' ? 2 : 12, () => new Float32Array(frames));
	const controller = new AbortController();
	const reason = new DOMException('The analysis was cancelled.', 'AbortError');
	const pending = calculateAudioAnalysisReportInWorker({ kind, scope: 'master', channels,
		sampleRate: 48_000, range: { startFrame: 0, endFrame: frames }, options: { size: 2_048 } }, {
		workerFactory: () => { throw new Error('The worker is unavailable.'); }, signal: controller.signal,
	});
	const timer = setTimeout(() => controller.abort(reason), 0);
	context.after(() => clearTimeout(timer));
	await assert.rejects(pending, error => error === reason);
	assert.ok(channels.every(channel => channel.length === frames));
});

test('report workers cancel without retaining borrowed PCM or publishing stale results', async () => {
	const worker = new Worker(); worker.stalled = true;
	const controller = new AbortController();
	const channels = [new Float32Array(16)];
	const pending = calculateAudioAnalysisReportInWorker({ kind: 'clipping', channels, sampleRate: 48_000, scope: 'master',
		range: { startFrame: 0, endFrame: 16 }, options: {} }, { signal: controller.signal, workerFactory: () => worker });
	controller.abort();
	await assert.rejects(pending, { name: 'AbortError' });
	assert.equal(worker.terminated, true);
	assert.equal(channels[0]?.byteLength, 64);
});

test('spectrum worker reports no peak for digital silence', () => {
	const report = calculateAudioAnalysisReport({
		kind: 'spectrum', channels: [new Float32Array(4096)], sampleRate: 48_000,
		scope: 'master', range: { startFrame: 0, endFrame: 4096 }, options: { size: 2048 },
	});
	assert.ok('peak' in report);
	assert.equal(report.peak, null);
});
