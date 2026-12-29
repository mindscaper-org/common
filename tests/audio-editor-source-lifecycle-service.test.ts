/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';

import { createRequiredSourceFixture, createSourceLifecycleFixture } from './helpers/audio-editor-source-lifecycle-fixture.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

test('visual-only still, generator, and timeline image sources do not enter the PCM missing-source fence', async () => {
	for (const kind of ['still', 'generator', 'image']) {
		const fixture = createSourceLifecycleFixture();
		const source = { id: `${kind}-source`, kind };
		await fixture.service.loadProjectSources({ id: `${kind}-project`, sources: [source],
			clips: [{ id: `${kind}-clip`, kind, sourceId: source.id }] });
		assert.deepEqual([...fixture.missingSourceIds], []);
	}
});
test('a required rendered-video source activates even when only its manifest references it', async () => {
	const fixture = createSourceLifecycleFixture();
	const source = Object.freeze({
		id: 'fallback-video', kind: 'video', storageKey: 'fallback-video',
		frameCount: 48, sampleRate: 48_000, width: 1_280, height: 720, frameRate: 24,
	});
	const project = Object.freeze({
		id: 'video-fallback-project', clips: Object.freeze([]), sources: Object.freeze([source]),
	});
	const controller = new AbortController();

	await fixture.service.loadProjectSources(project, {
		requiredVideoSourceIds: [source.id],
		signal: controller.signal,
	});
	assert.deepEqual(fixture.activatedVideoSources, [source]);

	await fixture.service.ensureProjectSourcesAvailable(project, {
		requiredVideoSourceIds: [source.id],
		signal: controller.signal,
	});
	assert.deepEqual(fixture.activatedVideoSources, [source, source]);
	assert.deepEqual(fixture.activatedVideoSignals, [controller.signal, controller.signal]);
});

test('required rendered-video activation rejects missing, wrong-kind, and unreadable sources', async () => {
	const audio = Object.freeze({ id: 'fallback-video', kind: 'audio' });
	const wrongKind = createSourceLifecycleFixture();
	await assert.rejects(
		wrongKind.service.loadProjectSources(
			{ id: 'project', clips: [], sources: [audio] },
			{ requiredVideoSourceIds: [audio.id] },
		),
		/must be video/iu,
	);
	await assert.rejects(
		wrongKind.service.loadProjectSources(
			{ id: 'project', clips: [], sources: [] },
			{ requiredVideoSourceIds: ['missing-video'] },
		),
		/unavailable/iu,
	);

	const failure = new Error('video body disappeared');
	const unreadable = createSourceLifecycleFixture({ videoFailure: failure });
	await assert.rejects(
		unreadable.service.loadProjectSources(
			{ id: 'project', clips: [], sources: [{ id: 'fallback-video', kind: 'video' }] },
			{ requiredVideoSourceIds: ['fallback-video'] },
		),
		(error) => error === failure,
	);
});

for (const operation of ['loadProjectSources', 'ensureProjectSourcesAvailable'] as const) {
	test(`${operation} rejects a required video whose activation was retired`, async () => {
		const fixture = createSourceLifecycleFixture({ videoResult: null });
		const source = { id: 'fallback-video', kind: 'video' };
		const project = { id: 'project', clips: [], sources: [source] };

		await assert.rejects(fixture.service[operation](project, { requiredVideoSourceIds: [source.id] }), {
			name: 'AbortError',
			message: /fallback-video/u,
		});
		assert.deepEqual(fixture.activatedVideoSources, [source]);
		assert.deepEqual([...fixture.missingSourceIds], []);
	});
}

test('late waveform PCM completion is discarded after a project switch', async () => {
	const fixture = createSourceLifecycleFixture();
	const pending = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 20 });
	fixture.replaceProject();
	fixture.resolveRead([new Float32Array(20)]);
	assert.equal(await pending, null);
	assert.equal(fixture.clipWaveformPcmRequests.size, 0);
	assert.equal(fixture.clipWaveformPcmWindows.size, 0);
	assert.equal(fixture.publishes(), 0);
});


test('short source buffers are cached and oversized buffers evict stale entries', () => {
	const fixture = createSourceLifecycleFixture();
	assert.equal(fixture.service.cacheSourceBuffer('source', { byteLength: 128 }), true);
	assert.equal(fixture.cachedBuffers.has('source'), true);
	assert.equal(fixture.service.cacheSourceBuffer('source', { byteLength: 2_048 }), false);
	assert.equal(fixture.cachedBuffers.has('source'), false);
});

test('clearing waveform windows also forgets in-flight ownership', () => {
	const fixture = createSourceLifecycleFixture();
	fixture.clipWaveformPcmRequests.set('clip', {
		sourceId: 'source', startFrame: 0, endFrame: 1, promise: Promise.resolve(null),
		viewport: true,
		abort: () => undefined,
	});
	fixture.clipWaveformPcmWindows.retain('clip', {
		clipId: 'clip', sourceId: 'source', startFrame: 0, endFrame: 1, channels: [],
	});
	fixture.service.clearWaveformPcmWindows();
	assert.equal(fixture.clipWaveformPcmRequests.size, 0);
	assert.equal(fixture.clipWaveformPcmWindows.size, 0);
});

test('source runtime invalidation clears only that source and suppresses its late waveform publication', async () => {
	const fixture = createSourceLifecycleFixture();
	fixture.cachedBuffers.set('source', {}); fixture.cachedBuffers.set('other', {});
	fixture.sourcePeaks.set('source', {}); fixture.sourcePeaks.set('other', {});
	fixture.clipWaveformPcmWindows.retain('cached', {
		clipId: 'cached', sourceId: 'source', startFrame: 0, endFrame: 1, channels: [],
	});
	fixture.clipWaveformPcmWindows.retain('other', {
		clipId: 'other', sourceId: 'other', startFrame: 0, endFrame: 1, channels: [],
	});
	const pending = fixture.service.requestWaveformPcmWindow('clip', { startFrame: 0, endFrame: 20 });
	fixture.clipWaveformPcmRequests.set('other', {
		sourceId: 'other', startFrame: 0, endFrame: 1, promise: Promise.resolve(null),
		viewport: true,
		abort: () => assert.fail('Invalidating a source must leave other reads running.'),
	});

	await fixture.service.invalidateSourceRuntime('source');

	assert.deepEqual([...fixture.cachedBuffers.keys()], ['other']);
	assert.deepEqual([...fixture.sourcePeaks.keys()], ['other']);
	assert.deepEqual([...fixture.clipWaveformPcmWindows.keys()], ['other']);
	assert.deepEqual([...fixture.clipWaveformPcmRequests.keys()], ['other']);
	assert.deepEqual(fixture.deletedAnalyses, ['peak:source']);
	assert.equal(fixture.sourceChunkProviders.has('source'), true);
	fixture.resolveRead([new Float32Array(20)]);
	assert.equal(await pending, null);
	assert.equal(fixture.publishes(), 0);
});

test('generated MIDI stays streamed through activation and graph preparation even for short clips', async () => {
	for (const operation of ['loadProjectSources', 'ensureProjectSourcesAvailable', 'prepareRequiredProjectSources'] as const) {
		const fixture = createRequiredSourceFixture({ generatedMidi: true, streamable: true });
		const result = await fixture.service[operation](fixture.project, { requiredAudioSourceIds: [fixture.source.id] });
		assert.equal(fixture.bufferReads(), 0, operation);
		if ('discard' in result) await result.discard();
	}
});

test('fallback-only required long sources replace stale providers before playback', async () => {
	const fixture = createRequiredSourceFixture({ long: true });
	const transients = await fixture.service.loadProjectSources(fixture.project, {
		requiredAudioSourceIds: [fixture.source.id],
	});
	assert.equal(transients.size, 0);
	assert.strictEqual(fixture.sourceChunkProviders.get(fixture.source.id), fixture.freshProvider);
	assert.equal(fixture.publishedProviders.length, 1);
	assert.equal(fixture.bufferReads(), 0);
});

test('provider retirement republishes the engine map before awaiting registry cleanup', async () => {
	const fixture = createRequiredSourceFixture({ long: true });
	await fixture.service.loadProjectSources(fixture.project, {
		requiredAudioSourceIds: [fixture.source.id],
	});
	const cleanupStarted = deferred<void>();
	const cleanupGate = deferred<void>();
	Object.assign(fixture.sourceChunkProviders, {
		async drain() {
			cleanupStarted.resolve();
			await cleanupGate.promise;
		},
	});

	const pending = fixture.service.retireSourceChunkProvider(fixture.source.id);
	await cleanupStarted.promise;
	assert.equal(fixture.sourceChunkProviders.has(fixture.source.id), false);
	assert.equal(fixture.publishedProviders.at(-1)?.has(fixture.source.id), false);
	cleanupGate.resolve();
	await pending;
});

test('discard and failed apply retire a staged long-source provider exactly once', async () => {
	const discarded = createRequiredSourceFixture({ long: true });
	const preparation = await discarded.service.prepareRequiredProjectSources(discarded.project, {
		requiredAudioSourceIds: [discarded.source.id],
	});
	await preparation.discard();
	await preparation.discard();
	assert.equal(discarded.providerDisposals(), 1);
	assert.deepEqual(discarded.sourceChunkProviders.get(discarded.source.id), { stale: true });

	const failed = createRequiredSourceFixture({ long: true });
	const failedPreparation = await failed.service.prepareRequiredProjectSources(failed.project, {
		requiredAudioSourceIds: [failed.source.id],
	});
	const failure = new Error('engine apply failed');
	await assert.rejects(
		failedPreparation.commit(() => { throw failure; }),
		(error: unknown) => error === failure,
	);
	await failedPreparation.discard();
	assert.equal(failed.providerDisposals(), 1);
	assert.deepEqual(failed.sourceChunkProviders.get(failed.source.id), { stale: true });
});

test('a later preparation failure retires earlier providers and preserves cleanup failure context', async () => {
	const preparationFailure = new Error('later metadata failed');
	const cleanupFailure = new Error('earlier provider cleanup failed');
	const fixture = createRequiredSourceFixture({
		long: true,
		metadataFailure: { storageKey: 'later-storage', error: preparationFailure },
		providerDisposalFailure: cleanupFailure,
	});
	const laterSource = Object.freeze({
		...fixture.source,
		id: 'later-source',
		storageKey: 'later-storage',
	});
	const project = Object.freeze({
		...fixture.project,
		sources: Object.freeze([fixture.source, laterSource]),
	});

	await assert.rejects(
		fixture.service.prepareRequiredProjectSources(project, {
			requiredAudioSourceIds: [fixture.source.id, laterSource.id],
		}),
		(error: unknown) => {
			assert.ok(error instanceof AggregateError);
			assert.deepEqual(error.errors, [preparationFailure, cleanupFailure]);
			assert.strictEqual(error.cause, preparationFailure);
			return true;
		},
	);
	assert.equal(fixture.providerDisposals(), 1);
	assert.deepEqual(fixture.sourceChunkProviders.get(fixture.source.id), { stale: true });
});

test('required long sources reject before whole-buffer decode when chunk streaming is unavailable', async () => {
	const fixture = createRequiredSourceFixture({ long: true, streamable: false });
	await assert.rejects(
		fixture.service.loadProjectSources(fixture.project, {
			requiredAudioSourceIds: [fixture.source.id],
		}),
		/required rendered fallback source.*playable chunk provider/iu,
	);
	assert.equal(fixture.bufferReads(), 0);
	assert.equal(fixture.sourceChunkProviders.has(fixture.source.id), false);
});

test('required short sources are reread and returned transiently when the shared cache is full', async () => {
	const fixture = createRequiredSourceFixture({ cacheFits: false });
	const transients = await fixture.service.loadProjectSources(fixture.project, {
		requiredAudioSourceIds: [fixture.source.id],
	});
	assert.equal(fixture.bufferReads(), 1);
	assert.equal(fixture.cachedBuffers.has(fixture.source.id), false, 'the stale buffer must be evicted');
	assert.equal(transients.get(fixture.source.id)?.length, 4);
	assert.equal(fixture.sourceChunkProviders.has(fixture.source.id), false);
});

test('required source preparation rejects missing bodies and geometry drift while ordinary loads stay best effort', async () => {
	for (const fixture of [
		createRequiredSourceFixture({ buffer: null }),
		createRequiredSourceFixture({ buffer: {
			length: 3, numberOfChannels: 2, sampleRate: 48_000,
			getChannelData: () => new Float32Array(3),
		} }),
		createRequiredSourceFixture({ metadata: null, long: true }),
	]) {
		await assert.rejects(
			fixture.service.loadProjectSources(fixture.project, {
				requiredAudioSourceIds: [fixture.source.id],
			}),
			/rendered fallback|required.*source|unavailable|geometry|metadata/iu,
		);
	}

	const ordinary = createRequiredSourceFixture({ buffer: null });
	ordinary.cachedBuffers.clear();
	ordinary.sourceChunkProviders.clear();
	const project = {
		...ordinary.project,
		clips: [{ id: 'ordinary-clip', sourceId: ordinary.source.id }],
	};
	const transients = await ordinary.service.loadProjectSources(project);
	assert.equal(transients.size, 0);
	assert.equal(ordinary.bufferReads(), 1);
	assert.equal(ordinary.statuses.length, 0, 'a legacy null decode remains a silent best-effort miss');
});

test('playback reapply source preparation enforces required fallback readiness', async () => {
	const fixture = createRequiredSourceFixture({ cacheFits: false });
	const playback = {
		...fixture.project,
		clips: [{ id: 'fallback-clip', kind: 'audio', sourceId: fixture.source.id }],
	};
	const prepared = await fixture.service.prepareRequiredProjectSources(playback, {
		requiredAudioSourceIds: [fixture.source.id],
	});
	await prepared.commit((inputs) => {
		assert.equal((inputs.sourceBuffers.get(fixture.source.id) as { length?: number } | undefined)?.length, 4);
	});

	const missing = createRequiredSourceFixture({ buffer: null });
	await assert.rejects(
		missing.service.prepareRequiredProjectSources(playback, {
			requiredAudioSourceIds: [missing.source.id],
		}),
		/rendered fallback|required.*source|unavailable/iu,
	);
});

test('required buffer publication carries stored keys without searching the inventory again', async () => {
	const fixture = createRequiredSourceFixture({ cacheByteLimit: 32 });
	const records = createFixtureArray(64, (index) => ({ ...fixture.source,
		id: `source-${String(index)}`, storageKey: `stored-${String(index)}`,
	}));
	let inventorySearches = 0;
	const sources = new Proxy(records, {
		get(target, key, receiver) {
			if (key === 'find') inventorySearches += 1;
			return Reflect.get(target, key, receiver) as unknown;
		},
	});
	const requiredAudioSourceIds = records.filter((_, index) => index % 4 === 3).map(({ id }) => id);
	const prepared = await fixture.service.prepareRequiredProjectSources({ ...fixture.project, sources }, { requiredAudioSourceIds });
	await prepared.commit(inputs => {
		assert.ok(requiredAudioSourceIds.every(id => inputs.sourceBuffers.get(id)?.length === 4));
	});
	assert.equal(fixture.bufferReads(), requiredAudioSourceIds.length);
	assert.equal(inventorySearches, 0);

	const last = records.at(-1)!;
	const current = { ...fixture.project, clips: [{ id: 'clip', sourceId: last.id }], sources: [last] };
	await fixture.service.ensureProjectSourcesAvailable(current);
	assert.equal(fixture.bufferReads(), requiredAudioSourceIds.length, 'the saved storage key still owns its cached PCM');
	await fixture.service.ensureProjectSourcesAvailable({ ...current, sources: [{ ...last, storageKey: 'replacement-storage' }] });
	assert.equal(fixture.bufferReads(), requiredAudioSourceIds.length + 1, 'a new storage key invalidates the cached PCM');
});

test('selected audio keeps both PCM inputs when decoding evicts an earlier buffer', async () => {
	for (const warm of [false, true]) {
		const firstBuffer = { length: 4, numberOfChannels: 2, sampleRate: 48_000, getChannelData: () => new Float32Array(4).fill(0.25) };
		const nextBuffer = { ...firstBuffer, getChannelData: () => new Float32Array(4).fill(-0.5) };
		const fixture = createRequiredSourceFixture({ cacheByteLimit: 32, cacheCapacityBytes: 32, buffer: nextBuffer });
		fixture.sourceChunkProviders.clear();
		const second = { ...fixture.source, id: 'second', storageKey: 'second-stored' };
		fixture.setProject({ ...fixture.project, sources: [fixture.source, second] });
		if (warm) assert.equal(fixture.service.cacheSourceBuffer(fixture.source.id, firstBuffer, fixture.source.storageKey), true);

		const selected = await fixture.service.prepareSelectedAudioSources([fixture.source.id, second.id], {
			signal: new AbortController().signal, assertCurrent: () => undefined,
		});

		assert.strictEqual(selected.sourceBuffers.get(fixture.source.id), warm ? firstBuffer : nextBuffer);
		assert.strictEqual(selected.sourceBuffers.get(second.id), nextBuffer);
		assert.equal(fixture.bufferReads(), warm ? 1 : 2);
		assert.deepEqual([...fixture.cachedBuffers.keys()], [second.id]);
	}
});

for (const operation of ['loadProjectSources', 'ensureProjectSourcesAvailable'] as const) {
	test(`${operation} hands off providerless audio even when the shared PCM cache cannot retain it`, async () => {
		for (const cacheCapacityBytes of [0, 32]) {
			const buffer = { length: 4, numberOfChannels: 2, sampleRate: 48_000, getChannelData: () => new Float32Array(4).fill(0.25) };
			const fixture = createRequiredSourceFixture({ cacheByteLimit: 32, cacheCapacityBytes, buffer });
			fixture.sourceChunkProviders.clear();
			const sources = [fixture.source, { ...fixture.source, id: 'other', storageKey: 'other-stored' }];
			const project = { ...fixture.project, sources, clips: sources.map(({ id }) => ({ id: `${id}-clip`, sourceId: id })) };
			const transient = await fixture.service[operation](project);

			const engineBuffers = new Map([...fixture.cachedBuffers, ...transient]);
			for (const source of sources) assert.strictEqual(engineBuffers.get(source.id), buffer);
			assert.equal(fixture.cachedBuffers.size, cacheCapacityBytes ? 1 : 0);
			assert.equal(fixture.sourceChunkProviders.size, 0);
			assert.equal(fixture.bufferReads(), 2);
		}
	});
}

test('a late product provider cannot replace audio prepared for a newer revision of the same project', async () => {
	const entered = deferred<void>();
	const loaded = deferred<unknown>();
	const fixture = createRequiredSourceFixture({ resolveProductAudioSource: () => {
		entered.resolve();
		return loaded.promise;
	} });
	const snapshot = { ...fixture.project, clips: [{ id: 'clip', sourceId: fixture.source.id }] };
	const successor = { marker: 'new revision' };
	const stale = new DOMException('The playback revision changed.', 'AbortError');
	let current = snapshot;
	fixture.setProject(current);
	let candidateDisposals = 0;
	const preparation = fixture.service.ensureProjectSourcesAvailable(snapshot, {
		assertCurrent() { if (current !== snapshot) throw stale; },
	});
	const rejected = assert.rejects(preparation, (error: unknown) => error === stale);
	await entered.promise;
	current = { ...snapshot, clips: [...snapshot.clips] };
	fixture.setProject(current);
	fixture.sourceChunkProviders.set(fixture.source.id, successor);
	loaded.resolve({ ...fixture.source, readStorageChunk() {}, dispose() { candidateDisposals += 1; } });

	await rejected;
	assert.strictEqual(fixture.sourceChunkProviders.get(fixture.source.id), successor);
	assert.deepEqual(fixture.publishedProviders, []);
	assert.equal(candidateDisposals, 1);
});

for (const operation of ['loadProjectSources', 'ensureProjectSourcesAvailable', 'prepareRequiredProjectSources'] as const) {
	test(`${operation} cancels promptly and releases a late product audio provider`, async () => {
		const entered = deferred<void>();
		const loaded = deferred<unknown>();
		const fixture = createRequiredSourceFixture({ resolveProductAudioSource: () => { entered.resolve(); return loaded.promise; } });
		fixture.sourceChunkProviders.clear();
		const controller = new AbortController();
		const reason = new DOMException('Cancel product audio preparation.', 'AbortError');
		const terminal = fixture.service[operation](fixture.project, {
			requiredAudioSourceIds: [fixture.source.id], signal: controller.signal,
		}).then(() => 'fulfilled', (error: unknown) => error);
		await entered.promise;
		controller.abort(reason);
		const prompt = await Promise.race([terminal, nextTurn('still waiting')]);
		let disposals = 0;
		loaded.resolve({ ...fixture.source, readStorageChunk() {}, dispose() { disposals += 1; } });
		assert.strictEqual(await terminal, reason);
		await nextTurn();
		assert.strictEqual(prompt, reason, 'cancellation must settle before the resolver returns');
		assert.equal(disposals, 1);
		assert.equal(fixture.sourceChunkProviders.size, 0);
		assert.deepEqual(fixture.publishedProviders, []);
		assert.deepEqual(fixture.statuses, []);
	});
}

test('abort promptly and atomically cancels signal-ignoring required source readiness', async () => {
	const timeout = Symbol('timeout');
	const outcomes = [];
	const stalls = [
		{ name: 'metadata', stall: 'metadata', long: false },
		{ name: 'metadata (long stream)', stall: 'metadata', long: true },
		{ name: 'context', stall: 'context', long: false },
		{ name: 'buffer', stall: 'buffer', long: false },
	] as const;
	for (const operationName of ['initial load', 'playback reapply'] as const) {
		for (const stallCase of stalls) {
			const fixture = createRequiredSourceFixture({
				stall: stallCase.stall,
				long: stallCase.long,
			});
			fixture.cachedBuffers.clear();
			fixture.sourceChunkProviders.clear();
			const controller = new AbortController();
			const reason = new DOMException(`cancel stalled ${stallCase.name} readiness`, 'AbortError');
			const loadOptions = {
				requiredAudioSourceIds: [fixture.source.id],
				signal: controller.signal,
			};
			const operation = operationName === 'initial load'
				? fixture.service.loadProjectSources(fixture.project, loadOptions)
				: fixture.service.prepareRequiredProjectSources(fixture.project, loadOptions);
			const terminal = operation.then(
				(value) => ({ kind: 'fulfilled' as const, value }),
				(error: unknown) => ({ kind: 'rejected' as const, error }),
			);
			await fixture.stallStarted;
			controller.abort(reason);
			const prompt = await Promise.race([
				terminal,
				delay(250, timeout, { ref: false }),
			]);
			fixture.resolveStall();
			await terminal;
			await nextTurn();
			outcomes.push({
				operationName,
				stall: stallCase.name,
				reason,
				prompt,
				cachedBuffers: fixture.cachedBuffers.size,
				providers: fixture.sourceChunkProviders.size,
				enginePublications: fixture.publishedProviders.length,
				missingSources: fixture.missingSourceIds.size,
				statuses: fixture.statuses.length,
			});
		}
	}

	for (const outcome of outcomes) {
		const label = `${outcome.operationName} ${outcome.stall}`;
		assert.notEqual(outcome.prompt, timeout, `${label} abort must not await the storage provider`);
		assert.equal(typeof outcome.prompt, 'object');
		if (typeof outcome.prompt !== 'object') continue;
		assert.equal(outcome.prompt.kind, 'rejected');
		if (outcome.prompt.kind !== 'rejected') continue;
		assert.equal(outcome.prompt.error, outcome.reason, `${label} must preserve the exact abort reason`);
		assert.equal(outcome.cachedBuffers, 0, `${label} late completion must not publish a buffer`);
		assert.equal(outcome.providers, 0, `${label} late completion must not publish a provider`);
		assert.equal(outcome.enginePublications, 0, `${label} late completion must not publish engine sources`);
		assert.equal(outcome.missingSources, 0, `${label} cancellation must not mark the source missing`);
		assert.equal(outcome.statuses, 0, `${label} cancellation must not publish an error status`);
	}
});
