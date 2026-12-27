/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createWaveformPcmWindowRequester } from '../src/common/editor/controller/source/internal/waveform-pcm-window-service.ts';
import { createWaveformPcmWindowCache } from '../src/common/editor/controller/source/internal/waveform-pcm-window-cache.ts';
import { createSourceChunkProviderRegistration } from '../src/common/editor/controller/source/internal/source-chunk-provider-registration.ts';
import { SourceChunkProviderRegistry } from '../src/common/editor/controller/source/source-chunk-provider-registry.ts';
import { createStoredChunkProvider } from '../src/common/editor/controller/source/source-audio.ts';
import type { SourceLifecycleServiceRuntime } from '../src/common/editor/controller/source/source-lifecycle-service.ts';
import { deferred } from './helpers/async-test-control.ts';

function fixture(peak: boolean, product = false, maximumEntries = 4) {
	const source = { id: 'source', storageKey: 'source', kind: 'audio', frameCount: 1000, channelCount: 1, sampleRate: 48_000, chunkFrames: 1000 };
	const metadata = { id: source.id, frameLength: source.frameCount, channelCount: 1, sampleRate: 48_000, chunkFrames: 1000, chunkCount: 1 };
	const project = { id: 'project', sources: [source], clips: [
		{ id: 'first', sourceId: source.id, durationFrames: 1000, sourceDurationFrames: 1000 },
		{ id: 'second', sourceId: source.id, durationFrames: 1000, sourceDurationFrames: 1000 },
	] };
	const pcm = [new Float32Array(1000)];
	const storedMetadata = deferred<typeof metadata>();
	const lookupStarted = deferred<void>();
	const store = { readSourceChunk: () => pcm };
	type Provider = ReturnType<typeof createStoredChunkProvider>;
	const registry = new SourceChunkProviderRegistry<string, Provider>();
	const readProviders: Provider[] = [];
	const productResult = deferred<Provider | null>();
	const productStarted = deferred<void>();
	const productSignals: (AbortSignal | undefined)[] = [];
	let createdProviders = 0;
	let metadataReads = 0;
	const registration = createSourceChunkProviderRegistration({
		createStoredChunkProviderCandidate() { createdProviders += 1; return createStoredChunkProvider(store, source, metadata); },
		sourceChunkProviders: registry,
		engine: {},
	});
	const buffers = new Map<string, unknown>();
	const runtime: SourceLifecycleServiceRuntime<unknown, typeof project, Provider> = {
		MAXIMUM_WAVEFORM_PCM_WINDOW_ENTRIES: maximumEntries, MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES: peak ? 16 : 1000,
		SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES: 1000, activateVideoSource: () => undefined,
		allProjectClips: value => value.clips, audioBufferChannels: () => [],
		clipSourceWindowRange: (_clip, startFrame, endFrame) => ({ startFrame, endFrame }),
		clipWaveformPcmRequests: new Map(), copy: {},
		createStoredChunkProviderCandidate: () => createStoredChunkProvider(store, source, metadata), engine: {},
		...(product ? { resolveProductAudioSource: ({ signal }: Readonly<{ signal?: AbortSignal }>) => {
			productSignals.push(signal);
			productStarted.resolve();
			return productResult.promise;
		} } : {}),
		findClip: (value, id) => value.clips.find(clip => clip.id === id),
		findSource: (value, id) => value.sources.find(candidate => candidate.id === id),
		generateStoredWaveformPeaks: () => null, generateWaveformPeaks: () => null,
		getProject: () => project, legacyPeakCacheKey: id => id, peakCacheKey: id => id,
		publishDocumentSnapshot: () => undefined, readStoredAudioBuffer: () => null,
		readWaveformPcmWindow: async provider => {
			readProviders.push(provider);
			await provider.readStorageChunk(0);
			return pcm;
		},
		readWaveformPeakWindow: async (provider, range) => {
			readProviders.push(provider);
			await provider.readStorageChunk(0);
			return { ...range, blockSize: 16, pixelsPerSample: 1 / 16, channels: [] };
		},
		setStatus: () => undefined, sourceAudioBufferBytes: () => 0,
		sourceBuffers: { ...buffers, [Symbol.iterator]: () => buffers.entries(), has: id => buffers.has(id), get: id => buffers.get(id),
			delete: id => buffers.delete(id), setIfFits: (id, value) => { buffers.set(id, value); return true; } },
		sourceChunkProviders: registry, sourcePcmBytes: () => 4000, sourcePeaks: new Map(), state: { missingSourceIds: new Set() },
		store: { getSourceMetadata: () => { metadataReads += 1; lookupStarted.resolve(); return storedMetadata.promise; },
			loadAnalysis: () => null, saveAnalysis: () => undefined },
		waveformPcmWindowContains: (window, range) => Boolean(window && window.startFrame <= range.startFrame && window.endFrame >= range.endFrame),
		waveformPeaksHaveRms: () => false,
	};
	const clipWaveformPcmWindows = createWaveformPcmWindowCache(
		runtime.MAXIMUM_WAVEFORM_PCM_WINDOW_ENTRIES, runtime.MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES,
	);
	return { request: createWaveformPcmWindowRequester({ ...runtime, clipWaveformPcmWindows }, registration.registerStoredChunkProvider),
		registration, registry, readProviders, source, metadata, storedMetadata, lookupStarted,
		productResult, productStarted, productSignals, createProvider: () => createStoredChunkProvider(store, source, metadata),
		createdProviders: () => createdProviders, metadataReads: () => metadataReads };
}

for (const peak of [false, true]) {
	test(`a late ${peak ? 'peak' : 'PCM'} waveform metadata lookup preserves the provider already captured by playback`, async () => {
		const f = fixture(peak);
		const waveform = f.request('first', { startFrame: 0, endFrame: 100, pixelWidth: 4 });
		await f.lookupStarted.promise;
		const playbackProvider = f.registration.registerStoredChunkProvider(f.source, f.metadata);
		assert.ok(playbackProvider);
		f.storedMetadata.resolve(f.metadata);
		assert.ok(await waveform);
		assert.strictEqual(f.registry.get(f.source.id), playbackProvider);
		assert.deepEqual(f.readProviders, [playbackProvider]);
		assert.doesNotThrow(() => playbackProvider.readStorageChunk(0));
		assert.equal(f.createdProviders(), 1);
	});
}

test('two clips sharing one source read distinct PCM windows after a single metadata lookup', async () => {
	const f = fixture(false);
	const first = f.request('first', { startFrame: 0, endFrame: 100 });
	const second = f.request('second', { startFrame: 100, endFrame: 200 });
	await f.lookupStarted.promise;
	f.storedMetadata.resolve(f.metadata);
	const [a, b] = await Promise.all([first, second]);
	assert.equal(a?.startFrame, 0);
	assert.equal(b?.startFrame, 100);
	assert.equal(f.metadataReads(), 1);
	assert.equal(f.createdProviders(), 1);
	assert.equal(f.readProviders.length, 2);
	assert.strictEqual(f.readProviders[0], f.readProviders[1]);
	assert.doesNotThrow(() => f.readProviders[0]!.readStorageChunk(0));
});

test('an oversized peak window and an exact PCM window share their source lookup', async () => {
	const f = fixture(true);
	const peak = f.request('first', { startFrame: 0, endFrame: 100, pixelWidth: 4 });
	const pcm = f.request('second', { startFrame: 100, endFrame: 110 });
	await f.lookupStarted.promise;
	f.storedMetadata.resolve(f.metadata);
	const [summary, exact] = await Promise.all([peak, pcm]);
	assert.ok(summary && 'blockSize' in summary);
	assert.ok(exact && !('blockSize' in exact));
	assert.equal(exact.startFrame, 100);
	assert.equal(f.metadataReads(), 1);
	assert.equal(f.readProviders.length, 2);
	assert.strictEqual(f.readProviders[0], f.readProviders[1]);
});

test('cancelling one waveform leaves shared product acquisition alive for another clip', async () => {
	const f = fixture(false, true);
	const controller = new AbortController();
	const reason = new Error('Cancel one waveform observer.');
	const first = f.request('first', { startFrame: 0, endFrame: 100, signal: controller.signal })
		.then(result => result, (error: unknown) => error);
	const second = f.request('second', { startFrame: 100, endFrame: 200 });
	await f.productStarted.promise;
	controller.abort(reason);
	const prompt = await Promise.race([first, nextTurn('still waiting for product PCM')]);
	const live = f.createProvider();
	f.productResult.resolve(live);

	assert.equal(prompt, reason);
	assert.equal(await first, reason);
	assert.equal((await second)?.startFrame, 100);
	assert.equal(f.productSignals.length, 1);
	assert.equal(f.productSignals[0]?.aborted, false);
	assert.strictEqual(f.registry.get(f.source.id), live);
	assert.deepEqual(f.readProviders, [live]);
});

test('a provider installed during a product miss bypasses stored waveform metadata', async () => {
	const f = fixture(false, true);
	const reading = f.request('first', { startFrame: 0, endFrame: 100 });
	await f.productStarted.promise;
	const installed = f.registration.registerStoredChunkProvider(f.source, f.metadata);
	f.productResult.resolve(null);
	const prompt = await Promise.race([reading, nextTurn('still waiting for stored metadata')]);
	f.storedMetadata.resolve(f.metadata);
	const result = await reading;

	assert.ok(result);
	assert.strictEqual(prompt, result);
	assert.equal(f.metadataReads(), 0);
	assert.deepEqual(f.readProviders, [installed]);
});

test('a failed stored waveform lookup can use the live provider acquired by playback', async () => {
	const f = fixture(false);
	const reading = f.request('first', { startFrame: 0, endFrame: 100 });
	await f.lookupStarted.promise;
	const installed = f.registration.registerStoredChunkProvider(f.source, f.metadata);
	f.storedMetadata.reject(new Error('The superseded metadata lookup failed.'));

	assert.equal((await reading)?.startFrame, 0);
	assert.deepEqual(f.readProviders, [installed]);
	assert.equal(f.createdProviders(), 1);
});

test('a failed stored waveform lookup still reports its error when no provider is live', async () => {
	const f = fixture(false);
	const failure = new Error('Stored metadata is unavailable.');
	const reading = f.request('first', { startFrame: 0, endFrame: 100 });
	await f.lookupStarted.promise;
	f.storedMetadata.reject(failure);

	await assert.rejects(reading, error => error === failure);
	assert.equal(f.createdProviders(), 0);
	assert.deepEqual(f.readProviders, []);
});

test('cancelling the final waveform observer disposes a late private product provider once', async () => {
	const f = fixture(false, true);
	const stopFirst = new AbortController();
	const stopSecond = new AbortController();
	const first = f.request('first', { startFrame: 0, endFrame: 100, signal: stopFirst.signal })
		.then(result => result, (error: unknown) => error);
	const second = f.request('second', { startFrame: 100, endFrame: 200, signal: stopSecond.signal })
		.then(result => result, (error: unknown) => error);
	await f.productStarted.promise;
	await nextTurn();
	stopFirst.abort();
	stopSecond.abort();
	await Promise.all([first, second]);
	const provider = f.createProvider();
	let releases = 0;
	f.productResult.resolve({
		...provider, dispose() { releases += 1; return provider.dispose(); },
	});
	await nextTurn();

	assert.equal(f.productSignals.length, 1);
	assert.equal(f.productSignals[0]?.aborted, true);
	assert.equal(releases, 1);
	assert.equal(f.registry.size, 0);
	assert.deepEqual(f.readProviders, []);
});

test('a later viewport of the same clip keeps its cold source acquisition', async () => {
	const f = fixture(false, true);
	const first = f.request('first', { startFrame: 0, endFrame: 100 });
	await f.productStarted.promise;
	const replacement = f.request('first', { startFrame: 200, endFrame: 300 })
		.then(result => result, (error: unknown) => error);
	await nextTurn();
	const calls = f.productSignals.length;
	const cancelled = f.productSignals[0]?.aborted;
	const live = f.createProvider();
	f.productResult.resolve(live);
	const [obsolete, latest] = await Promise.all([first, replacement]);

	assert.equal(calls, 1);
	assert.equal(cancelled, false);
	assert.equal(obsolete, null);
	assert.ok(latest && typeof latest === 'object' && 'startFrame' in latest);
	assert.equal(latest.startFrame, 200);
	assert.deepEqual(f.readProviders, [live]);
});

for (const zoomOut of [false, true]) {
	test(`zooming ${zoomOut ? 'out' : 'in'} keeps an in-flight waveform provider acquisition`, async () => {
		const f = fixture(true, true);
		const pcm = { startFrame: 0, endFrame: 10 };
		const peak = { startFrame: 0, endFrame: 100, pixelWidth: 4 };
		const previous = f.request('first', zoomOut ? pcm : peak);
		await f.productStarted.promise;
		const replacement = f.request('first', zoomOut ? peak : pcm);
		await nextTurn();
		const acquisitions = f.productSignals.length;
		const cancelled = f.productSignals[0]?.aborted;
		const live = f.createProvider();
		f.productResult.resolve(live);
		const [obsolete, latest] = await Promise.all([previous, replacement]);

		assert.equal(acquisitions, 1);
		assert.equal(cancelled, false);
		assert.equal(obsolete, null);
		assert.ok(latest);
		assert.equal('blockSize' in latest, zoomOut);
		assert.deepEqual(f.readProviders, [live]);
	});
}

for (const replacementClip of ['first', 'second']) {
	test(`a peak viewport replacing the first request with ${replacementClip} keeps the source acquisition`, async () => {
		const f = fixture(true, true, 1);
		const previous = f.request('first', { startFrame: 0, endFrame: 100, pixelWidth: 4 });
		await f.productStarted.promise;
		const replacement = f.request(replacementClip, { startFrame: 200, endFrame: 300, pixelWidth: 20 });
		await nextTurn();
		const acquisitions = f.productSignals.length;
		const cancelled = f.productSignals[0]?.aborted;
		const live = f.createProvider();
		f.productResult.resolve(live);
		const [obsolete, latest] = await Promise.all([previous, replacement]);

		assert.equal(acquisitions, 1);
		assert.equal(cancelled, false);
		assert.equal(obsolete, null);
		assert.ok(latest && 'blockSize' in latest);
		assert.deepEqual(f.readProviders, [live]);
	});
}

test('contained PCM windows share the metadata lookup and sample read for one clip', async () => {
	const f = fixture(false);
	const first = f.request('first', { startFrame: 0, endFrame: 100 });
	const contained = f.request('first', { startFrame: 20, endFrame: 80 });
	await f.lookupStarted.promise;
	f.storedMetadata.resolve(f.metadata);

	const [initial, reused] = await Promise.all([first, contained]);
	assert.equal(f.metadataReads(), 1);
	assert.equal(f.readProviders.length, 1);
	assert.ok(initial);
	assert.strictEqual(reused, initial);
});
