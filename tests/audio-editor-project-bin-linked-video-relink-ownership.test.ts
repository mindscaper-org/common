/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { changedVideoFile, createHarness, deferred, FIRST_LOCATOR, replacementBinding } from './helpers/project-bin-video-relink-harness.ts';

for (const heldPhase of ['binding acknowledgement', 'derivatives', 'activation'] as const) {
	for (const change of ['remove', 'replace', 'unrelated'] as const) {
		test(`published video relink respects ${change} edits during ${heldPhase}`, async () => {
			const entered = deferred<void>();
			const release = deferred<void>();
			const hold = () => { entered.resolve(); return release.promise; };
			const fixture = createHarness({
				relink: async (_projectId, _source, _locatorId, options) => {
					options.assertCanPublish();
					if (heldPhase === 'binding acknowledgement') await hold();
					return replacementBinding(FIRST_LOCATOR);
				},
				deleteDerivatives: heldPhase === 'derivatives' ? hold : undefined,
				activate: async () => {
					if (heldPhase === 'activation') await hold();
					return { mediaUrl: 'soundscaper-app://linked' };
				},
			});
			const sourceId = 'video-solo-source';
			fixture.missingSourceIds.add(sourceId);
			const pending = fixture.service.relinkLinkedVideo('bin-solo-video', changedVideoFile(), FIRST_LOCATOR,
				{ allowChangedContent: true }).catch((error: unknown) => error);
			await entered.promise;
			const sources = fixture.project.sources.filter(source => change !== 'remove' || source.id !== sourceId)
				.map(source => source.id === sourceId && change === 'replace' ? { ...source, storageKey: 'replacement' } : { ...source });
			fixture.setProject({ ...fixture.project, sources });
			release.resolve();
			const outcome = await pending;
			if (change === 'unrelated') assert.equal(outcome, sourceId);
			else assert.ok(outcome instanceof Error && outcome.name === 'AbortError');
			assert.equal(fixture.order.includes('derivatives'), heldPhase !== 'binding acknowledgement' || change === 'unrelated');
			assert.equal(fixture.order.includes('activate'), heldPhase === 'activation' || change === 'unrelated');
			assert.equal(fixture.publishCount, change === 'unrelated' ? 1 : 0);
			assert.equal(fixture.missingSourceIds.has(sourceId), change !== 'unrelated');
			assert.deepEqual(fixture.releases, []);
		});
	}
}
