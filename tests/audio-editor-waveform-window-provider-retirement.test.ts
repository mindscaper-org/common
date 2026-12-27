/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { deferred } from './helpers/async-test-control.ts';

import {
	STORED_CHUNK_PROVIDER_DISPOSED_ERROR_NAME,
	isRetiredSourceReadError,
} from '../src/common/editor/controller/source/source-audio.ts';
import { SOURCE_PCM_READ_SESSION_RELEASED_ERROR_NAME } from '../src/common/editor/storage/source-pcm-read-session.ts';
import {
	createSourceLifecycleService,
	type SourceLifecycleServiceRuntime,
} from '../src/common/editor/controller/source/source-lifecycle-service.ts';

interface FixtureProject {
	readonly id: string;
	readonly clips: ReadonlyArray<Readonly<{ id: string; sourceId: string; durationFrames: number }>>;
	readonly sources: ReadonlyArray<Readonly<{ id: string; kind: string; frameCount: number; storageKey: string }>>;
}

function createFixture(readFailure: unknown, overrides: Pick<Partial<SourceLifecycleServiceRuntime>,
	'resolveProductAudioSource' | 'readWaveformPcmWindow' | 'readWaveformPeakWindow' | 'MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES'
	| 'clipWaveformPeakRequests' | 'clipWaveformPeakWindows'> = {}) {
	const source = { id: 'source', kind: 'audio', frameCount: 100, storageKey: 'source' };
	const clip = { id: 'clip', sourceId: source.id, durationFrames: 100 };
	let project: FixtureProject = { id: 'project-a', clips: [clip], sources: [source] };
	const clipWaveformPcmRequests = new Map<string, unknown>();
	const sourceChunkProviders = new Map<string, unknown>([['source', { id: 'provider' }]]);
	const statuses: Array<readonly [string, string]> = [];
	const runtime = {
		MAXIMUM_WAVEFORM_PCM_WINDOW_ENTRIES: 2,
		MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: 100,
		SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES: 1_024,
		activateVideoSource: async () => undefined,
		allProjectClips: (value: FixtureProject) => value.clips,
		audioBufferChannels: () => [],
		clipSourceWindowRange: (_value: unknown, startFrame: number, endFrame: number) => ({ startFrame, endFrame }),
		clipWaveformPcmRequests,
		copy: {},
		createStoredChunkProviderCandidate: () => ({ id: 'created-provider' }),
		engine: { getAudioContext: async () => null },
		findClip: (value: FixtureProject, id: string) => value.clips.find((candidate) => candidate.id === id),
		findSource: (value: FixtureProject, id: string) => value.sources.find((candidate) => candidate.id === id),
		generateStoredWaveformPeaks: async () => ({ levels: [] }),
		generateWaveformPeaks: async () => ({ levels: [] }),
		getProject: () => project,
		legacyPeakCacheKey: (id: string) => `legacy:${id}`,
		peakCacheKey: (id: string) => `peak:${id}`,
		publishDocumentSnapshot: () => undefined,
		readStoredAudioBuffer: async () => null,
		readWaveformPcmWindow: () => Promise.reject(readFailure),
		setStatus: (message: string, state: string) => { statuses.push([message, state]); },
		sourceAudioBufferBytes: (value: Readonly<{ byteLength: number }>) => value.byteLength,
		sourceBuffers: {
			has: () => false,
			get: () => undefined,
			delete: () => false,
			setIfFits: () => true,
		},
		sourceChunkProviders,
		sourcePcmBytes: () => 0,
		sourcePeaks: new Map<string, unknown>(),
		state: { missingSourceIds: new Set<string>() },
		store: { deleteAnalysis: async () => undefined },
		waveformPcmWindowContains: () => false,
		waveformPeaksHaveRms: () => true,
		...overrides,
	} as unknown as SourceLifecycleServiceRuntime;
	return {
		clipWaveformPcmRequests,
		replaceProject() { project = { ...project, id: 'project-b' }; },
		sourceChunkProviders,
		service: createSourceLifecycleService(runtime),
		statuses,
	};
}

test('a waveform window whose provider was retired resolves empty instead of surfacing an error', async () => {
	for (const name of [
		SOURCE_PCM_READ_SESSION_RELEASED_ERROR_NAME,
		STORED_CHUNK_PROVIDER_DISPOSED_ERROR_NAME,
	]) {
		const failure = new Error('the provider serving this window was retired');
		failure.name = name;
		const fixture = createFixture(failure);
		// Reporting this put a generic error over the status bar while an
		// unrelated export was still running; the row simply asks again.
		assert.equal(await fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 20 }), null);
		assert.equal(fixture.clipWaveformPcmRequests.size, 0);
		assert.deepEqual(fixture.statuses, []);
	}
});

test('a waveform window still reports a genuine read failure', async () => {
	const failure = new Error('the stored PCM could not be decoded');
	const fixture = createFixture(failure);
	await assert.rejects(
		fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 20 }),
		(error: unknown) => error === failure,
	);
	assert.equal(fixture.clipWaveformPcmRequests.size, 0);
});

test('retired-source read recognition covers both retirement paths and nothing else', () => {
	const released = new Error('released');
	released.name = SOURCE_PCM_READ_SESSION_RELEASED_ERROR_NAME;
	const disposed = new Error('disposed');
	disposed.name = STORED_CHUNK_PROVIDER_DISPOSED_ERROR_NAME;
	assert.equal(isRetiredSourceReadError(released), true);
	assert.equal(isRetiredSourceReadError(disposed), true);
	assert.equal(isRetiredSourceReadError(new Error('decode failed')), false);
	assert.equal(isRetiredSourceReadError(null), false);
});


test('an in-flight product waveform acquisition preserves a provider already installed by playback', async () => {
	const candidate = deferred<unknown>();
	const started = deferred<void>();
	let disposals = 0;
	const live = Object.freeze({ id: 'playback-provider' });
	const fixture = createFixture(undefined, {
		resolveProductAudioSource: () => { started.resolve(); return candidate.promise; },
		readWaveformPcmWindow: (provider) => {
			assert.equal(provider, live);
			return [new Float32Array(20).fill(0.5)];
		},
	});
	fixture.sourceChunkProviders.delete('source');
	const request = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 20 });
	await started.promise;
	fixture.sourceChunkProviders.set('source', live);
	candidate.resolve({ channelCount: 1, frameCount: 100, sampleRate: 48_000, chunkFrames: 100,
		readStorageChunk: async () => [], dispose() { disposals++; } });
	assert.ok(await request);
	assert.equal(fixture.sourceChunkProviders.get('source'), live);
	assert.equal(disposals, 1);
});

for (const kind of ['PCM', 'peak'] as const) {
	test(`cancelling ${kind} waveform provider preparation releases the late result without installing it`, async () => {
		const entered = deferred<void>();
		const loaded = deferred<unknown>();
		const fixture = createFixture(undefined, {
			MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: kind === 'PCM' ? 100 : 16,
			clipWaveformPeakRequests: new Map(), clipWaveformPeakWindows: new Map(),
			resolveProductAudioSource: () => { entered.resolve(); return loaded.promise; },
			readWaveformPcmWindow: () => { throw new Error('A cancelled waveform must skip PCM reads.'); },
			readWaveformPeakWindow: () => { throw new Error('A cancelled waveform must skip peak reads.'); },
		});
		fixture.sourceChunkProviders.clear();
		const controller = new AbortController();
		const reason = new DOMException('Cancel waveform provider preparation.', 'AbortError');
		const terminal = fixture.service.requestWaveformPcmWindow('clip', {
			startFrame: 0, endFrame: 80, pixelWidth: 8, ...(kind === 'PCM' ? { signal: controller.signal } : {}),
		}).then(result => result, (error: unknown) => error);
		await entered.promise;
		if (kind === 'PCM') controller.abort(reason);
		else await fixture.service.invalidateSourceRuntime('source');
		const prompt = await Promise.race([terminal, nextTurn('still waiting')]);
		let disposals = 0;
		loaded.resolve({ channelCount: 1, frameCount: 100, sampleRate: 48_000, chunkFrames: 100,
			readStorageChunk() {}, dispose() { disposals += 1; },
		});
		await terminal;
		await nextTurn();
		assert.strictEqual(prompt, kind === 'PCM' ? reason : null);
		assert.equal(disposals, 1);
		assert.equal(fixture.sourceChunkProviders.size, 0);
		assert.deepEqual(fixture.statuses, []);
	});
}

for (const reset of ['clear', 'invalidate'] as const) {
	test(`${reset} releases peak analysis waiters even when the reader ignores cancellation`, async () => {
		const entered = deferred<void>();
		const finish = deferred<void>();
		const signals: AbortSignal[] = [];
		const fixture = createFixture(undefined, {
			MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: 16,
			readWaveformPeakWindow: async (_provider, range, options) => {
				if (options.signal) signals.push(options.signal);
				entered.resolve();
				await finish.promise;
				return { ...range, blockSize: 8, pixelsPerSample: 1 / 8, channels: [] };
			},
		});
		const viewport = { startFrame: 0, endFrame: 80, pixelWidth: 8 };
		const pending = fixture.service.requestWaveformPcmWindow('clip', viewport);
		await entered.promise;
		if (reset === 'clear') fixture.service.clearWaveformPcmWindows();
		else await fixture.service.invalidateSourceRuntime('source');
		const prompt = await Promise.race([pending, nextTurn('still analyzing')]);
		finish.resolve();

		assert.equal(await pending, null);
		assert.equal(prompt, null);
		assert.equal(signals[0]?.aborted, true);
	});

	test(`${reset} refreshes peak windows when the lifecycle creates its own caches`, async () => {
		let reads = 0;
		const fixture = createFixture(undefined, {
			MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: 16,
			readWaveformPeakWindow: (_provider, range) => {
				reads += 1;
				return { ...range, blockSize: 8, pixelsPerSample: 1 / 8, channels: [] };
			},
		});
		const viewport = { startFrame: 0, endFrame: 80, pixelWidth: 8 };
		const first = await fixture.service.requestWaveformPcmWindow('clip', viewport);
		assert.ok(first);
		if (reset === 'clear') fixture.service.clearWaveformPcmWindows();
		else await fixture.service.invalidateSourceRuntime('source');

		const refreshed = await fixture.service.requestWaveformPcmWindow('clip', viewport);
		assert.ok(refreshed);
		assert.notStrictEqual(refreshed, first);
		assert.equal(reads, 2);
	});
}

test('a cancelled peak observer stops waiting while a concurrent observer shares the result', async () => {
	const entered = deferred<void>();
	const finish = deferred<void>();
	let reads = 0;
	const fixture = createFixture(undefined, {
		MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: 16,
		readWaveformPeakWindow: async (_provider, range) => {
			reads += 1;
			entered.resolve();
			await finish.promise;
			return { ...range, blockSize: 8, pixelsPerSample: 1 / 8, channels: [] };
		},
	});
	const viewport = { startFrame: 0, endFrame: 80, pixelWidth: 8 };
	const controller = new AbortController();
	const reason = new Error('Cancel this waveform observer.');
	const terminal = fixture.service.requestWaveformPcmWindow('clip', { ...viewport, signal: controller.signal })
		.then(result => result, (error: unknown) => error);
	await entered.promise;
	const shared = fixture.service.requestWaveformPcmWindow('clip', viewport);
	controller.abort(reason);
	const prompt = await Promise.race([terminal, nextTurn('still analyzing')]);
	finish.resolve();

	assert.equal(prompt, reason);
	assert.equal(await terminal, reason);
	const peak = await shared;
	assert.ok(peak && 'blockSize' in peak);
	assert.equal(peak.blockSize, 8);
	assert.equal(reads, 1);
});

function heldPeakFixture() {
	const started = deferred<void>();
	const finish = deferred<void>();
	const signals: AbortSignal[] = [];
	const fixture = createFixture(undefined, {
		MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: 16,
		readWaveformPcmWindow: (_provider, range) => [new Float32Array(range.endFrame - range.startFrame)],
		readWaveformPeakWindow: async (_provider, range, options) => {
			if (options.signal) signals.push(options.signal);
			started.resolve();
			await finish.promise;
			return { ...range, blockSize: 8, pixelsPerSample: 1 / 8, channels: [] };
		},
	});
	return { ...fixture, started, finish, signals, viewport: { startFrame: 0, endFrame: 80, pixelWidth: 8 } };
}

test('releasing an offscreen waveform viewport stops unobserved peak analysis', async () => {
	const fixture = heldPeakFixture();
	const pending = fixture.service.requestWaveformPcmWindow('clip', fixture.viewport);
	await fixture.started.promise;
	await fixture.service.requestWaveformPcmWindow('clip', { releaseViewport: true });
	const prompt = await Promise.race([pending, nextTurn('still analyzing an offscreen waveform')]);
	fixture.finish.resolve();

	assert.equal(prompt, null);
	assert.equal(await pending, null);
	assert.equal(fixture.signals[0]?.aborted, true);
});

test('releasing a waveform viewport leaves a joined peak observer active', async () => {
	const fixture = heldPeakFixture();
	const viewport = fixture.service.requestWaveformPcmWindow('clip', fixture.viewport);
	await fixture.started.promise;
	const controller = new AbortController();
	const observer = fixture.service.requestWaveformPcmWindow('clip', { ...fixture.viewport, signal: controller.signal });
	await fixture.service.requestWaveformPcmWindow('clip', { releaseViewport: true });
	const stillReading = !fixture.signals[0]?.aborted;
	fixture.finish.resolve();

	const result = await observer;
	assert.ok(result && 'blockSize' in result);
	assert.strictEqual(await viewport, result);
	assert.equal(stillReading, true);
	assert.equal(fixture.signals.length, 1);
});

test('cancelled final peak observer releases its pending analysis', async () => {
	const fixture = heldPeakFixture();
	const controller = new AbortController();
	const reason = new Error('Cancel the last peak observer.');
	const pending = fixture.service.requestWaveformPcmWindow('clip', { ...fixture.viewport, signal: controller.signal });
	const rejected = assert.rejects(pending, error => error === reason);
	await fixture.started.promise;
	controller.abort(reason);
	await rejected;
	const stopped = fixture.signals[0]?.aborted;
	fixture.finish.resolve();

	assert.equal(stopped, true);
});

test('zooming in replaces a speculative peak request with exact waveform PCM', async () => {
	const fixture = heldPeakFixture();
	const pending = fixture.service.requestWaveformPcmWindow('clip', fixture.viewport);
	await fixture.started.promise;
	const exact = await fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 10 });
	const prompt = await Promise.race([pending, nextTurn('still analyzing the previous zoom')]);
	fixture.finish.resolve();

	assert.ok(exact && !('blockSize' in exact));
	assert.equal(prompt, null);
	assert.equal(await pending, null);
	assert.equal(fixture.signals[0]?.aborted, true);
});

test('zooming out replaces a speculative exact PCM request with waveform peaks', async () => {
	const started = deferred<void>();
	const finish = deferred<void>();
	const signals: AbortSignal[] = [];
	const fixture = createFixture(undefined, {
		MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: 16,
		readWaveformPcmWindow: async (_provider, range, options) => {
			if (options?.signal) signals.push(options.signal);
			started.resolve();
			await finish.promise;
			return [new Float32Array(range.endFrame - range.startFrame)];
		},
		readWaveformPeakWindow: (_provider, range) => ({ ...range, blockSize: 8, pixelsPerSample: 1 / 8, channels: [] }),
	});
	const pending = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 10 });
	await started.promise;
	const peak = await fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 80, pixelWidth: 8 });
	const prompt = await Promise.race([pending, nextTurn('still reading exact PCM from the previous zoom')]);
	finish.resolve();

	assert.ok(peak && 'blockSize' in peak);
	assert.equal(prompt, null);
	assert.equal(await pending, null);
	assert.equal(signals[0]?.aborted, true);
});

for (const kind of ['PCM', 'peak'] as const) {
	test(`a product source finishing after a project switch ends the obsolete ${kind} waveform request quietly`, async () => {
		const entered = deferred<void>();
		const loaded = deferred<unknown>();
		const fixture = createFixture(undefined, {
			MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: kind === 'PCM' ? 100 : 16,
			resolveProductAudioSource: () => { entered.resolve(); return loaded.promise; },
			readWaveformPcmWindow: () => { throw new Error('An obsolete waveform must skip PCM reads.'); },
			readWaveformPeakWindow: () => { throw new Error('An obsolete waveform must skip peak reads.'); },
		});
		fixture.sourceChunkProviders.clear();
		const request = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 80, pixelWidth: 8 });
		await entered.promise;
		fixture.replaceProject();
		let disposals = 0;
		loaded.resolve({ channelCount: 1, frameCount: 100, sampleRate: 48_000, chunkFrames: 100,
			readStorageChunk() {}, dispose() { disposals += 1; },
		});

		assert.equal(await request, null);
		assert.equal(disposals, 1);
		assert.equal(fixture.sourceChunkProviders.size, 0);
		assert.deepEqual(fixture.statuses, []);
	});
}

test('a product waveform still reports acquisition errors for the current project', async () => {
	const failure = new Error('The active product source could not be opened.');
	const fixture = createFixture(undefined, { resolveProductAudioSource: () => { throw failure; } });
	fixture.sourceChunkProviders.clear();
	await assert.rejects(fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 20 }), (error: unknown) => error === failure);
});
