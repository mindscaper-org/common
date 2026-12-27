/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { activateStoredSourceWithProgress } from '../src/common/editor/controller/source/internal/stored-source-activation.ts';
import { generateStoredWaveformPeaksFallback, WAVEFORM_PEAKS_VERSION, type StoredWaveformAnalysisOptions } from '../src/common/editor/controller/source/waveform-analysis.ts';
import type { SourceLifecycleCopy, SourceLifecycleSource } from '../src/common/editor/controller/source/source-lifecycle-service.ts';
import { createSourceRuntimeComposition, type SourceRuntimeCompositionDependencies } from '../src/common/editor/controller/source/source-runtime-composition.ts';
import { createProjectVisualService } from '../src/common/editor/controller/document/project-visual-service.ts';
import { deferred, remainsPending, settle } from './helpers/async-test-control.ts';

test('the production source composition preserves progress and cancellation through its waveform adapter', async () => {
	let pulls = 0;
	const controller = new AbortController();
	const source = { id: 'source', frameCount: 4, channelCount: 1, sampleRate: 48_000, chunkFrames: 2 };
	const buffers = new Map<string, AudioBuffer>();
	const ports = {
		state: { missingSourceIds: new Set(), recordingStarting: false, recorder: null },
		copy: { ready: 'ready', audioAnalysisWorkerFailed: 'worker failed', audioAnalysisFailed: 'analysis failed' },
		engine: {},
		sourceBuffers: Object.assign(buffers, { setIfFits: () => false }),
		sourceChunkProviders: new Map(), sourcePeaks: new Map(),
		playbackProjects: {},
		createProjectVisualService,
		store: {
			readSourceChunk: async () => { throw new Error('Waveform scan must use the bounded chunk iterator'); },
			async *readSourceChunks() {
				pulls++; yield { channels: [Float32Array.of(0, 1)], frames: 2 };
				pulls++; yield { channels: [Float32Array.of(1, 0)], frames: 2 };
			},
			saveAnalysis: async () => { throw new Error('Cancelled waveform must not be saved'); },
		},
	};
	const dependencies = new Proxy(ports, { get(target, key) {
		return Reflect.get(target, key) ?? (() => { throw new Error(`Unexpected source composition port ${String(key)}`); });
	} }) as unknown as SourceRuntimeCompositionDependencies;
	const { sourceLifecycle } = createSourceRuntimeComposition(dependencies);
	const progress: number[] = [];
	await assert.rejects(sourceLifecycle.activateStoredSource(source, {
		...source, chunkCount: 2,
	}, { requireChunkStream: true, signal: controller.signal, onProgress(value) {
		progress.push(value); controller.abort();
	} }), { name: 'AbortError' });
	assert.deepEqual(progress, [0.49]);
	assert.equal(pulls, 1);
	assert.equal(ports.sourcePeaks.size, 0);
});

test('source activation carries cancellation through stored waveform scanning and avoids stale caches', async () => {
	const fixture = activationFixture();
	const controller = new AbortController();
	await assert.rejects(activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
		requireChunkStream: true, signal: controller.signal, onProgress() { controller.abort(); },
	}), { name: 'AbortError' });
	assert.equal(fixture.pulls(), 1);
	assert.equal(fixture.sourcePeaks.size, 0);
	assert.equal(fixture.saved(), 0);
});

for (const heldPhase of ['audio context', 'PCM decode'] as const) {
	test(`source activation can cancel while waiting for ${heldPhase}`, async () => {
		const fixture = activationFixture();
		const entered = deferred<void>();
		const release = deferred<object>();
		const abort = new AbortController();
		const reason = new Error('Replace the active source');
		const calls: string[] = [];
		Object.assign(fixture.runtime, {
			registerStoredChunkProvider: () => null,
			engine: { getAudioContext: () => {
				calls.push('context');
				if (heldPhase === 'PCM decode') return {};
				entered.resolve();
				return release.promise;
			} },
			readStoredAudioBuffer: () => {
				calls.push('decode');
				entered.resolve();
				return release.promise;
			},
			cacheSourceBuffer: () => { calls.push('cache'); },
		});
		const pending = activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, { signal: abort.signal });
		const rejection = assert.rejects(pending, (error: unknown) => error === reason);
		await entered.promise;
		abort.abort(reason);
		try { assert.equal(await remainsPending(pending), false); }
		finally { release.resolve({}); await rejection; }
		assert.deepEqual(calls, heldPhase === 'PCM decode' ? ['context', 'decode'] : ['context']);
		assert.equal(fixture.saved(), 0);
	});
}

for (const streamed of [false, true]) {
	test(`source activation can cancel while ${streamed ? 'streamed' : 'buffered'} waveform generation is pending`, async () => {
		const fixture = activationFixture();
		const abort = new AbortController();
		const reason = new Error('Cancel this waveform');
		const entered = deferred<void>();
		const release = deferred<object>();
		const signals: Array<AbortSignal | undefined> = [];
		const generate = (signal?: AbortSignal) => {
			signals.push(signal);
			entered.resolve();
			return release.promise;
		};
		Object.assign(fixture.runtime, {
			cacheSourceBuffer: () => undefined,
			generateWaveformPeaks: (_channels: readonly Float32Array[], _copy: SourceLifecycleCopy, signal?: AbortSignal) => generate(signal),
			generateStoredWaveformPeaks: (_store: unknown, _source: SourceLifecycleSource, _copy: SourceLifecycleCopy,
				options?: StoredWaveformAnalysisOptions) => generate(options?.signal),
		});
		const pending = activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
			buffer: streamed ? null : {}, requireChunkStream: streamed, signal: abort.signal,
		});
		const rejection = assert.rejects(pending, (error: unknown) => error === reason);
		await entered.promise;
		abort.abort(reason);
		try { assert.equal(await remainsPending(pending), false); }
		finally { release.resolve({}); await rejection; }
		assert.deepEqual(signals, [abort.signal]);
		assert.equal(fixture.saved(), 0);
		assert.equal(fixture.sourcePeaks.size, 0);
	});
}

test('waveform activation reports final completion only after the analysis cache is stored', async () => {
	const fixture = activationFixture();
	const progress: number[] = [];
	await activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
		requireChunkStream: true, onProgress(value) {
			if (value === 1) assert.equal(fixture.saved(), 1);
			progress.push(value);
		},
	});
	assert.deepEqual(progress, [0.49, 0.98, 1]);
	assert.equal(fixture.sourcePeaks.size, 1);
});

test('short stored sources use the composed audio context and full-buffer waveform path', async () => {
	const fixture = activationFixture();
	const context = { kind: 'offline-audio-context' };
	const buffer = { channels: [Float32Array.of(0, 1, 0, -1)] };
	const cached: unknown[] = [];
	Object.assign(fixture.runtime, {
		registerStoredChunkProvider: () => null,
		engine: { getAudioContext: () => context },
		readStoredAudioBuffer: (_store: unknown, _source: SourceLifecycleSource, value: unknown) => {
			assert.equal(value, context);
			return buffer;
		},
		audioBufferChannels: (value: typeof buffer) => value.channels,
		generateWaveformPeaks: (channels: readonly Float32Array[]) => ({ channels }),
		cacheSourceBuffer: (_sourceId: string, value: unknown) => { cached.push(value); },
	});

	const peaks = await activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {});
	assert.deepEqual(peaks, { channels: buffer.channels });
	assert.deepEqual(cached, [buffer]);
});

test('precomputed import peaks activate short chunk sources without rereading stored PCM', async () => {
	const fixture = activationFixture();
	const peaks = { version: WAVEFORM_PEAKS_VERSION, channelCount: 1, levels: [] };
	const progress: number[] = [];
	const result = await activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
		peaks, onProgress: (value) => { progress.push(value); },
	});
	assert.equal(result, peaks);
	assert.equal(fixture.sourcePeaks.get('source'), peaks);
	assert.equal(fixture.pulls(), 0);
	assert.equal(fixture.saved(), 1);
	assert.deepEqual(progress, [1]);
});

test('import playback activates without awaiting optional waveform persistence', async () => {
	const fixture = activationFixture();
	const peaks = { version: WAVEFORM_PEAKS_VERSION, channelCount: 1, levels: [] };
	Object.assign(fixture.runtime.store, { saveAnalysis: () => { throw new Error('Import must defer this write'); } });
	const result = await activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, { peaks, persistPeaks: false });
	assert.equal(result, peaks);
	assert.equal(fixture.sourcePeaks.get('source'), peaks);
	assert.equal(fixture.pulls(), 0);
});

for (const persistPeaks of [false, true]) {
	test(`failed progress preserves previous peaks when activation ${persistPeaks ? 'cannot save' : 'defers saving'}`, async () => {
		const fixture = activationFixture();
		const previous = { levels: [1] };
		const replacement = { levels: [2] };
		const progressError = new Error('The active project changed during progress publication');
		fixture.sourcePeaks.set('source', previous);
		const stored = new Map([['source', previous]]);
		Object.assign(fixture.runtime.store, {
			saveAnalysis: () => { throw new Error('The analysis store is full'); },
			deleteAnalysis: (key: string) => { stored.delete(key); },
		});
		await assert.rejects(activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
			peaks: replacement, persistPeaks, onProgress: () => { throw progressError; },
		}), (error: unknown) => error === progressError);
		assert.strictEqual(fixture.sourcePeaks.get('source'), previous);
		assert.strictEqual(stored.get('source'), previous);
	});
}

for (const successorSucceeds of [true, false]) {
	test(`waveform rollback ${successorSucceeds ? 'preserves an identical reentrant publication' : 'restores peaks after both reentrant publications fail'}`, async () => {
		const fixture = activationFixture();
		const previous = { levels: [1] };
		const replacement = { levels: [2] };
		const initialFailure = new Error('Cancel the earlier progress observer');
		const successorFailure = new Error('Cancel the later progress observer');
		const successors: Promise<unknown>[] = [];
		fixture.sourcePeaks.set('source', previous);
		await assert.rejects(activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
			peaks: replacement, persistPeaks: false,
			onProgress: () => {
				const successor = activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
					peaks: replacement, persistPeaks: false,
					onProgress: () => { if (!successorSucceeds) throw successorFailure; },
				});
				successors.push(successor.catch((error: unknown) => error));
				throw initialFailure;
			},
		}), (error: unknown) => error === initialFailure);
		const [successorOutcome] = await Promise.all(successors);
		assert.strictEqual(successorOutcome, successorSucceeds ? replacement : successorFailure);
		assert.strictEqual(fixture.sourcePeaks.get('source'), successorSucceeds ? replacement : previous);
	});
}

test('precomputed import peaks retain cache rollback when activation is cancelled while saving', async () => {
	const fixture = activationFixture();
	const controller = new AbortController();
	const removed: string[] = [];
	Object.assign(fixture.runtime.store, {
		saveAnalysis: () => { controller.abort(); },
		deleteAnalysis: (key: string) => { removed.push(key); },
	});
	await assert.rejects(activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
		peaks: { version: WAVEFORM_PEAKS_VERSION, channelCount: 1, levels: [] }, signal: controller.signal,
	}), { name: 'AbortError' });
	assert.equal(fixture.pulls(), 0);
	assert.deepEqual(removed, ['source']);
	assert.equal(fixture.sourcePeaks.size, 0);
});

test('late cancellation removes a waveform cache saved while cancellation was pending', async () => {
	const fixture = activationFixture();
	const controller = new AbortController();
	const removed: string[] = [];
	Object.assign(fixture.runtime.store, {
		saveAnalysis: () => { controller.abort(); },
		deleteAnalysis: (key: string) => { removed.push(key); },
	});
	await assert.rejects(activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
		requireChunkStream: true, signal: controller.signal,
	}), { name: 'AbortError' });
	assert.deepEqual(removed, ['source']);
	assert.equal(fixture.sourcePeaks.size, 0);
});

for (const variant of ['different peaks', 'reused peaks', 'pending acknowledgement'] as const) {
	test(`an obsolete activation cannot delete a newer write with ${variant}`, async () => {
		const fixture = activationFixture();
		const abort = new AbortController();
		const entered = deferred<void>();
		const release = deferred<void>();
		const enteredNewer = deferred<void>();
		const releaseNewer = deferred<void>();
		const original = { levels: [1] };
		const replacement = variant === 'reused peaks' ? original : { levels: [2] };
		const stored = new Map<string, unknown>();
		let writes = 0;
		Object.assign(fixture.runtime.store, {
			saveAnalysis: (key: string, value: unknown) => {
				stored.set(key, value);
				if (++writes !== 1) {
					enteredNewer.resolve();
					return variant === 'pending acknowledgement' ? releaseNewer.promise : undefined;
				}
				entered.resolve();
				return release.promise;
			},
			deleteAnalysis: (key: string) => { stored.delete(key); },
		});
		const obsolete = activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
			peaks: original, signal: abort.signal,
		});
		const rejection = assert.rejects(obsolete, { name: 'AbortError' });
		await entered.promise;
		abort.abort();
		const newer = activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, { peaks: replacement });
		try {
			if (variant === 'pending acknowledgement') {
				await enteredNewer.promise;
				release.resolve();
				await settle();
				assert.strictEqual(stored.get('source'), replacement);
			} else await newer;
		} finally {
			release.resolve();
			releaseNewer.resolve();
			await Promise.all([newer, rejection]);
		}
		assert.strictEqual(fixture.sourcePeaks.get('source'), replacement);
		assert.strictEqual(stored.get('source'), replacement);
	});
}

test('a failed replacement write leaves rollback of the obsolete activation responsible for its own cache row', async () => {
	const fixture = activationFixture();
	const abort = new AbortController();
	const entered = deferred<void>();
	const release = deferred<void>();
	const original = { levels: [1] };
	const replacement = { levels: [2] };
	const stored = new Map<string, unknown>();
	Object.assign(fixture.runtime.store, {
		saveAnalysis: (key: string, value: unknown) => {
			if (value !== original) throw new Error('Analysis store full');
			stored.set(key, value);
			entered.resolve();
			return release.promise;
		},
		deleteAnalysis: (key: string) => { stored.delete(key); },
	});
	const obsolete = activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
		peaks: original, signal: abort.signal,
	});
	const rejection = assert.rejects(obsolete, { name: 'AbortError' });
	await entered.promise;
	abort.abort();
	try { await activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, { peaks: replacement }); }
	finally { release.resolve(); await rejection; }
	assert.strictEqual(fixture.sourcePeaks.get('source'), replacement);
	assert.equal(stored.has('source'), false);
});

for (const heldPhase of ['waveform generation', 'save acknowledgement'] as const) {
	test(`an older activation completing ${heldPhase} cannot replace newer peaks`, async () => {
		const fixture = activationFixture();
		const entered = deferred<void>();
		const release = deferred<void>();
		const original = { levels: [1] };
		const replacement = { levels: [2] };
		const stored = new Map<string, unknown>();
		Object.assign(fixture.runtime, {
			generateStoredWaveformPeaks: async () => {
				if (heldPhase === 'waveform generation') { entered.resolve(); await release.promise; }
				return original;
			},
		});
		Object.assign(fixture.runtime.store, {
			saveAnalysis: async (key: string, value: unknown) => {
				stored.set(key, value);
				if (heldPhase === 'save acknowledgement' && value === original) { entered.resolve(); await release.promise; }
			},
		});
		const older = activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, { requireChunkStream: true });
		await entered.promise;
		try { await activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, { peaks: replacement }); }
		finally { release.resolve(); assert.strictEqual(await older, original); }
		assert.strictEqual(fixture.sourcePeaks.get('source'), replacement);
		assert.strictEqual(stored.get('source'), replacement);
	});
}

for (const unsupported of [false, true]) {
	test(`obsolete ${unsupported ? 'native decode fallback' : 'decoded PCM'} preserves the newer playable buffer`, async () => {
		const fixture = activationFixture();
		const entered = deferred<void>();
		const decode = deferred<object>();
		const original = { name: 'first buffer' };
		const replacement = { name: 'active buffer' };
		const buffers = new Map<string, unknown>();
		let registrations = 0;
		Object.assign(fixture.runtime, {
			registerStoredChunkProvider: () => (registrations++ === 0 && unsupported) ? {} : null,
			engine: { getAudioContext: () => ({}) },
			readStoredAudioBuffer: () => { entered.resolve(); return decode.promise; },
			cacheSourceBuffer: (sourceId: string, value: unknown) => { buffers.set(sourceId, value); },
			generateWaveformPeaks: () => ({}),
		});
		Object.assign(fixture.runtime.sourceBuffers, { delete: (key: string) => buffers.delete(key) });
		const older = activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {});
		await entered.promise;
		try {
			await activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, { buffer: replacement, peaks: {} });
		} finally {
			if (unsupported) decode.reject(new DOMException('Cannot decode into a native buffer', 'NotSupportedError'));
			else decode.resolve(original);
			await older;
		}
		assert.strictEqual(buffers.get('source'), replacement);
	});
}

test('late cancellation preserves a failed waveform cache cleanup', async () => {
	const fixture = activationFixture();
	const controller = new AbortController();
	const failure = new Error('cache cleanup failed');
	Object.assign(fixture.runtime.store, {
		saveAnalysis: () => { controller.abort(); },
		deleteAnalysis: () => { throw failure; },
	});
	await assert.rejects(activateStoredSourceWithProgress(fixture.runtime, fixture.source, null, {
		requireChunkStream: true, signal: controller.signal,
	}), (error: unknown) => error instanceof AggregateError && error.errors.includes(failure));
	assert.equal(fixture.sourcePeaks.size, 0);
});

function activationFixture() {
	let pulls = 0;
	let saved = 0;
	const source = { id: 'source', frameCount: 4, channelCount: 1 };
	const sourcePeaks = new Map<string, unknown>();
	const runtime = {
		SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES: 32,
		registerStoredChunkProvider: () => ({}),
		cacheSourceBuffer: () => { throw new Error('Unexpected full buffer cache'); },
		audioBufferChannels: () => [], copy: {},
		engine: { getAudioContext: () => { throw new Error('Unexpected audio context request'); } },
		generateStoredWaveformPeaks: (_store: unknown, _source: SourceLifecycleSource, _copy: SourceLifecycleCopy, options?: StoredWaveformAnalysisOptions) =>
			generateStoredWaveformPeaksFallback({ async *readSourceChunks() {
				pulls++; yield { channels: [Float32Array.of(0, 1)], frames: 2 };
				pulls++; yield { channels: [Float32Array.of(1, 0)], frames: 2 };
			} }, source, options),
		generateWaveformPeaks: () => { throw new Error('Unexpected full buffer analysis'); },
		peakCacheKey: (id: string) => id,
		readStoredAudioBuffer: () => { throw new Error('Unexpected full buffer read'); },
		sourceBuffers: { ...new Map(), [Symbol.iterator]: () => new Map<string, unknown>()[Symbol.iterator](),
			has: () => false, get: () => undefined, delete: () => true, setIfFits: () => false },
		sourcePcmBytes: () => 16, sourcePeaks,
		store: {
			getSourceMetadata: () => null,
			loadAnalysis: () => null,
			saveAnalysis: () => { saved++; },
			deleteAnalysis: () => undefined,
		},
	};
	return { runtime, source, sourcePeaks, pulls: () => pulls, saved: () => saved };
}
