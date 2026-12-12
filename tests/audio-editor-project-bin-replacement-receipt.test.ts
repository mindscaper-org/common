/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { deferred } from './helpers/async-test-control.ts';
import { clipFixture, createHarness, projectFixture } from './helpers/project-bin-service-harness.ts';

for (const changedHistory of [false, true]) test(`cancelling while the replacement acknowledgement is held, changed history=${changedHistory}`, async () => {
	const admitted = deferred<void>();
	const receipt = deferred<void>();
	const target = clipFixture({ id: 'bin', sourceId: 'original', binItemId: 'original-item' });
	const candidate = clipFixture({ id: 'candidate', sourceId: 'replacement', binItemId: 'replacement-item' });
	const base = projectFixture({ projectBinClips: [target] });
	const imported = projectFixture({ id: base.id, projectBinClips: [target, candidate] });
	const harness = createHarness(base, {
		importProjectBinFile: async (_file, { onImported }) => {
			harness.replaceImportedDocument(imported);
			onImported({ clipId: candidate.id });
			admitted.resolve();
			await receipt.promise;
			return { clipId: candidate.id };
		},
	});
	const preparation = harness.service.prepareProjectBinReplacement(target.id, { name: 'replacement.wav' });
	const cancelled = assert.rejects(preparation, { name: 'AbortError' });
	await admitted.promise;
	const history = { present: imported, undoStack: ['newer'] };
	if (changedHistory) harness.replaceImportedDocument(imported, history);
	const teardown = harness.service.cancelAllProjectBinReplacements();
	receipt.resolve();
	await Promise.all([cancelled, teardown]);
	assert.equal(harness.project, changedHistory ? imported : base);
	if (changedHistory) assert.equal(harness.history, history);
	assert.deepEqual(harness.deletedSources, changedHistory ? [] : ['replacement']);
	assert.equal(harness.importing, false);
});
