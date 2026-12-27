/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { EDITOR_PROJECT_TASK_SCOPE } from '../src/common/editor/controller/shared/lifecycle.ts';
import { activateStoredSourceWithProgress } from '../src/common/editor/controller/source/internal/stored-source-activation.ts';
import { remainsPending } from './helpers/async-test-control.ts';
import { audioFile, createHarness, deferred, FIRST_LOCATOR, OLD_BINDING, replacementBinding } from './helpers/project-bin-audio-relink-harness.ts';

for (const heldPhase of ['binding lookup', 'digest'] as const) {
	for (const interruption of ['project switch', 'disposal'] as const) {
		test(`linked audio classification releases ${heldPhase} on ${interruption}`, async () => {
			const entered = deferred<void>();
			const release = deferred<void>();
			const reason = new Error('Cancel linked audio classification');
			let digestSignal: AbortSignal | undefined;
			const fixture = createHarness(heldPhase === 'binding lookup'
				? { getBinding: async () => { entered.resolve(); await release.promise; return OLD_BINDING; } }
				: { digest: async (_file, options) => {
					digestSignal = options.signal;
					entered.resolve(); await release.promise; return OLD_BINDING.sha256;
				} });
			const request = fixture.service.classifyLinkedAudioRelink('bin-audio', audioFile());
			const outcome = request.catch((error: unknown) => error);
			await entered.promise;
			if (interruption === 'project switch') fixture.lifetime.cancelScope(EDITOR_PROJECT_TASK_SCOPE, reason);
			else await fixture.service.dispose();
			try {
				assert.equal(await remainsPending(request), false);
				if (heldPhase === 'digest') assert.equal(digestSignal?.aborted, true);
				const error = await outcome;
				if (interruption === 'project switch') assert.strictEqual(error, reason);
				else assert.ok(error instanceof Error && error.name === 'AbortError');
			} finally { release.resolve(); await outcome; }
			assert.deepEqual(fixture.order, ['binding']);
		});
	}
}

test('project cancellation reaches relink activation while its waveform reader is held', async () => {
	const reading = deferred<void>();
	const release = deferred<{ levels: number[] }>();
	const reason = new Error('Cancel the relink during waveform analysis');
	const sourcePeaks = new Map<string, { levels: number[] }>();
	let activationSignal: AbortSignal | undefined;
	const fixture = createHarness({
		missing: false,
		activate: (source, metadata, options) => {
			activationSignal = options?.signal;
			return activateStoredSourceWithProgress({
				SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES: 16,
				audioBufferChannels: () => [], cacheSourceBuffer: () => undefined, copy: {}, engine: {},
				generateStoredWaveformPeaks: () => { reading.resolve(); return release.promise; },
				generateWaveformPeaks: () => { throw new Error('Unexpected native decode'); },
				peakCacheKey: id => id, readStoredAudioBuffer: () => { throw new Error('Unexpected PCM read'); },
				registerStoredChunkProvider: () => ({}), sourcePcmBytes: () => 32, sourcePeaks,
				sourceBuffers: Object.assign(new Map(), { setIfFits: () => false }),
				store: { getSourceMetadata: () => null, loadAnalysis: () => null, saveAnalysis: () => undefined },
			}, source, metadata, { ...options, requireChunkStream: true });
		},
	});
	const pending = fixture.service.relinkLinkedAudio('bin-audio', audioFile(), FIRST_LOCATOR);
	const error = pending.catch((failure: unknown) => failure);
	await reading.promise;
	fixture.lifetime.cancelScope(EDITOR_PROJECT_TASK_SCOPE, reason);
	try {
		assert.strictEqual(activationSignal, fixture.relinks[0]?.options.signal);
		assert.equal(await remainsPending(pending), false);
		assert.strictEqual(await error, reason);
		assert.equal(fixture.missingSourceIds.has('audio-source'), true);
		assert.equal(fixture.order.filter(stage => stage === 'retire').length, 2);
	} finally {
		release.resolve({ levels: [1] });
		await error;
	}
	assert.equal(sourcePeaks.size, 0);
	assert.deepEqual(fixture.releases, []);
});

for (const heldPhase of ['binding lookup', 'digest', 'candidate inspection'] as const) {
	test(`cancelling linked audio relink releases the candidate during ${heldPhase}`, async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const reason = new Error('Cancel before retiring the audio provider');
		const hold = () => { entered.resolve(); return release.promise; };
		const fixture = createHarness({
			getBinding: async () => {
				if (heldPhase === 'binding lookup') await hold();
				return OLD_BINDING;
			},
			digest: async () => {
				if (heldPhase === 'digest') await hold();
				return heldPhase === 'candidate inspection' ? 'different content' : OLD_BINDING.sha256;
			},
			admitCandidate: hold,
		});
		const request = fixture.service.relinkLinkedAudio('bin-audio', audioFile(), FIRST_LOCATOR, { allowChangedContent: true });
		const outcome = request.catch((error: unknown) => error);
		await entered.promise;
		fixture.lifetime.cancelScope(EDITOR_PROJECT_TASK_SCOPE, reason);
		try {
			assert.equal(await remainsPending(request), false);
			assert.strictEqual(await outcome, reason);
			assert.deepEqual(fixture.releases, [{ kind: 'audio', ...FIRST_LOCATOR }]);
		} finally { release.resolve(); await outcome; }
		assert.equal(fixture.order.includes('retire'), false);
		assert.equal(fixture.relinks.length, 0);
	});
}

test('cancellation at binding acknowledgement clears the old audio caches before reporting missing', async () => {
	const reason = new Error('Cancel after the new binding is durable');
	const cachedAudio = new Map([['audio-source', { buffer: true, peaks: true }]]);
	const fixture = createHarness({
		missing: false,
		relink: (_projectId, _source, _locatorId, options) => {
			options.assertCanPublish();
			fixture.lifetime.cancelScope(EDITOR_PROJECT_TASK_SCOPE, reason);
			return replacementBinding(FIRST_LOCATOR);
		},
		invalidate: (sourceId) => { cachedAudio.delete(sourceId); },
	});
	await assert.rejects(fixture.service.relinkLinkedAudio('bin-audio', audioFile(), FIRST_LOCATOR), error => error === reason);
	assert.equal(cachedAudio.has('audio-source'), false);
	assert.equal(fixture.missingSourceIds.has('audio-source'), true);
	assert.deepEqual(fixture.order, ['binding', 'timeline', 'preview', 'retire', 'relink', 'invalidate', 'publish']);
	assert.deepEqual(fixture.releases, []);
});

test('cancelling postpublication metadata lookup does not wait for storage or activate late', async () => {
	const reading = deferred<void>();
	const metadata = deferred<object>();
	const reason = new Error('Cancel before installing the rebound source');
	const fixture = createHarness({ missing: false, metadata: () => { reading.resolve(); return metadata.promise; } });
	const pending = fixture.service.relinkLinkedAudio('bin-audio', audioFile(), FIRST_LOCATOR);
	const outcome = pending.catch((error: unknown) => error);
	await reading.promise;
	fixture.lifetime.cancelScope(EDITOR_PROJECT_TASK_SCOPE, reason);
	try {
		assert.equal(await remainsPending(pending), false);
		assert.strictEqual(await outcome, reason);
		assert.equal(fixture.missingSourceIds.has('audio-source'), true);
	} finally {
		metadata.resolve({ chunkCount: 1 });
		await outcome;
	}
	assert.deepEqual(fixture.order, [
		'binding', 'timeline', 'preview', 'retire', 'relink', 'invalidate', 'metadata', 'publish',
	]);
	assert.deepEqual(fixture.releases, []);
});
