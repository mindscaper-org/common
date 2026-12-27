/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { raceAbortableRead } from '../src/common/foundation/abort-race.ts';
import { remainsPending } from './helpers/async-test-control.ts';
import { changedVideoFile, createHarness, deferred, FIRST_LOCATOR, OLD_BINDING, replacementBinding, SECOND_LOCATOR, videoFile } from './helpers/project-bin-video-relink-harness.ts';

test('disposing video relink releases the candidate while its binding lookup is held', async () => {
	const entered = deferred<void>();
	const release = deferred<void>();
	const fixture = createHarness({ getBinding: async () => {
		entered.resolve(); await release.promise; return OLD_BINDING;
	} });
	const rejected = assert.rejects(fixture.service.relinkLinkedVideo('bin-video', videoFile(), FIRST_LOCATOR), { name: 'AbortError' });
	await entered.promise;
	const disposal = fixture.service.dispose();
	try {
		assert.equal(await remainsPending(disposal), false);
		assert.deepEqual(fixture.releases, [FIRST_LOCATOR]);
	} finally {
		release.resolve();
		await Promise.all([disposal, rejected]);
	}
	assert.deepEqual(fixture.order, ['binding', 'release']);
});

test('disposing video relink releases its candidate while changed-content admission is held', async () => {
	const entered = deferred<AbortSignal>();
	const release = deferred<void>();
	const fixture = createHarness({ admitCandidate: (_file, _source, options) => {
		entered.resolve(options.signal);
		return release.promise;
	} });
	const rejected = assert.rejects(fixture.service.relinkLinkedVideo('bin-solo-video', changedVideoFile(), FIRST_LOCATOR,
		{ allowChangedContent: true }), { name: 'AbortError' });
	const signal = await entered.promise;
	const disposal = fixture.service.dispose();
	try {
		assert.equal(signal.aborted, true);
		assert.equal(await remainsPending(disposal), false);
		assert.deepEqual(fixture.releases, [FIRST_LOCATOR]);
	} finally {
		release.resolve();
		await Promise.all([disposal, rejected]);
	}
	assert.deepEqual(fixture.order, ['binding', 'probe', 'release']);
});

test('cancellation before publication restores the still-owned previous visual', async () => {
	const entered = deferred<AbortSignal>();
	const fixture = createHarness({
		missing: false,
		relink: (_projectId, _source, _locatorId, options) => new Promise((_resolve, reject) => {
			entered.resolve(options.signal);
			options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
		}),
		activate: (_source, options) => {
			options.signal.throwIfAborted();
			return { mediaUrl: 'soundscaper-app://restored-video' };
		},
	});
	const first = fixture.service.relinkLinkedVideo('bin-video', videoFile(), FIRST_LOCATOR).catch((error: unknown) => error);
	const cancelledSignal = await entered.promise;
	fixture.supersedeRelink();
	assert.strictEqual(await first, cancelledSignal.reason);
	assert.deepEqual(fixture.order, ['binding', 'timeline', 'preview', 'revoke', 'relink', 'activate', 'release']);
	assert.equal(fixture.missingSourceIds.has('video-source'), false);
	assert.deepEqual(fixture.releases, [FIRST_LOCATOR]);
});

test('a later video relink cancels recovery as it takes ownership of the visual', async () => {
	const entered = deferred<AbortSignal>();
	const release = deferred<object>();
	const failure = new Error('First binding could not publish');
	let writes = 0;
	let activations = 0;
	const fixture = createHarness({
		missing: false,
		relink: (_projectId, _source, _locatorId, options) => {
			if (++writes === 1) throw failure;
			options.assertCanPublish();
			return replacementBinding(SECOND_LOCATOR);
		},
		activate: (_source, options) => {
			if (++activations === 1) {
				entered.resolve(options.signal);
				return raceAbortableRead(() => release.promise, options.signal);
			}
			return { mediaUrl: 'soundscaper-app://new-video' };
		},
	});
	const first = fixture.service.relinkLinkedVideo('bin-video', videoFile(), FIRST_LOCATOR).catch((error: unknown) => error);
	const recovery = await entered.promise;
	try {
		assert.equal(await fixture.service.relinkLinkedVideo('bin-video', videoFile(), SECOND_LOCATOR), 'video-source');
		assert.equal(recovery.aborted, true);
		assert.equal(await remainsPending(first), false);
		assert.strictEqual(await first, failure);
	} finally { release.resolve({}); await first; }
	assert.equal(fixture.missingSourceIds.has('video-source'), false);
	assert.deepEqual(fixture.revokedIds, ['video-source', 'video-source']);
	assert.deepEqual(fixture.releases, [FIRST_LOCATOR]);
});

test('cancellation after a changed binding commits still purges the previous derivatives', async () => {
	const invalidations: string[] = [];
	const fixture = createHarness({
		missing: false,
		relink: (_projectId, _source, _locatorId, options) => {
			options.assertCanPublish();
			fixture.supersedeRelink();
			return replacementBinding(FIRST_LOCATOR);
		},
		deleteDerivatives: (sourceId) => { invalidations.push(sourceId); },
	});
	let bindingConfirmed = false;
	await assert.rejects(fixture.service.relinkLinkedVideo('bin-solo-video', changedVideoFile(), FIRST_LOCATOR, {
		allowChangedContent: true,
		changedContentProxyInvalidation: {
			commit() {},
			confirmBindingPublished() { bindingConfirmed = true; },
		},
	}), { name: 'AbortError' });
	assert.equal(bindingConfirmed, true);
	assert.deepEqual(invalidations, ['video-solo-source']);
	assert.equal(fixture.order.includes('activate'), false);
	assert.equal(fixture.missingSourceIds.has('video-solo-source'), true);
	assert.deepEqual(fixture.releases, []);
});

test('a late changed binding acknowledgement leaves the successor derivatives owned', async () => {
	const published = deferred<void>();
	const acknowledged = deferred<void>();
	const fixture = createHarness({
		missing: false,
		relink: async (_projectId, _source, locatorId, options) => {
			options.assertCanPublish();
			if (locatorId === FIRST_LOCATOR.locatorId) {
				published.resolve(); await acknowledged.promise;
				return replacementBinding(FIRST_LOCATOR);
			}
			return replacementBinding(SECOND_LOCATOR);
		},
	});
	const first = assert.rejects(fixture.service.relinkLinkedVideo('bin-solo-video', changedVideoFile(), FIRST_LOCATOR,
		{ allowChangedContent: true }), { name: 'AbortError' });
	await published.promise;
	try {
		assert.equal(await fixture.service.relinkLinkedVideo('bin-solo-video', videoFile(), SECOND_LOCATOR), 'video-solo-source');
	} finally { acknowledged.resolve(); await first; }
	assert.equal(fixture.order.includes('derivatives'), false);
	assert.equal(fixture.publishCount, 1);
	assert.deepEqual(fixture.releases, []);
});
