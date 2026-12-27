/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { remainsPending } from './helpers/async-test-control.ts';
import { createHarness, deferred, FIRST_LOCATOR, OLD_BINDING, videoFile } from './helpers/project-bin-video-relink-harness.ts';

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
