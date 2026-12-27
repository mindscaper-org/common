/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { audioFile, createHarness, deferred, FIRST_LOCATOR, OLD_BINDING, projectFixture, replacementBinding } from './helpers/project-bin-audio-relink-harness.ts';

for (const heldPhase of ['binding', 'retirement'] as const) {
	test(`a relink rechecks the requested revision after ${heldPhase}`, async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const hold = () => { entered.resolve(); return release.promise; };
		const fixture = createHarness(heldPhase === 'binding'
			? { getBinding: async () => { await hold(); return OLD_BINDING; } }
			: { retire: hold });
		const file = audioFile();
		const text = file.text.bind(file);
		let digestReads = 0;
		Object.assign(file, { text: () => { digestReads++; return text(); } });
		const pending = assert.rejects(fixture.service.relinkLinkedAudio('bin-audio', file, FIRST_LOCATOR), /project target changed/u);
		await entered.promise;
		fixture.setProject({ ...fixture.project, revision: fixture.project.revision + 1 });
		release.resolve();
		await pending;
		assert.equal(digestReads, heldPhase === 'binding' ? 0 : 1);
		assert.equal(fixture.relinks.length, 0);
		assert.equal(fixture.order.includes('activate'), heldPhase === 'retirement');
		assert.deepEqual(fixture.releases, [{ kind: 'audio', ...FIRST_LOCATOR }]);
	});
}

for (const change of ['remove item', 'reassign item', 'replace source', 'unrelated edit'] as const) {
	test(`linked audio eligibility revalidates the selected item after ${change}`, async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const project = projectFixture();
		const fixture = createHarness({ project, getBinding: async () => {
			entered.resolve(); await release.promise; return OLD_BINDING;
		} });
		const eligibility = fixture.service.canRelinkLinkedAudio('bin-audio');
		await entered.promise;
		const original = project.sources[0]!;
		const sources = change === 'replace source'
			? [{ ...original, storageKey: 'replacement-storage' }, ...project.sources.slice(1)]
			: [...project.sources, { ...original, id: 'alternate-audio-source', storageKey: 'alternate-storage' }];
		const clips = project.projectBin.clips.filter(clip => change !== 'remove item' || clip.id !== 'bin-audio')
			.map(clip => change === 'reassign item' && clip.id === 'bin-audio'
				? { ...clip, sourceId: 'alternate-audio-source' } : clip);
		fixture.setProject({ ...project, revision: project.revision + 1, sources, projectBin: { clips } });
		release.resolve();
		assert.equal(await eligibility, change === 'unrelated edit');
	});
}

for (const heldPhase of ['binding acknowledgement', 'invalidation', 'metadata', 'activation'] as const) {
	test(`a published relink cannot affect replacement audio during ${heldPhase}`, async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const hold = () => { entered.resolve(); return release.promise; };
		const fixture = createHarness({
			relink: async (_projectId, _source, _locatorId, options) => {
				options.assertCanPublish();
				if (heldPhase === 'binding acknowledgement') await hold();
				return replacementBinding(FIRST_LOCATOR);
			},
			invalidate: heldPhase === 'invalidation' ? hold : undefined,
			metadata: async () => {
				if (heldPhase === 'metadata') await hold();
				return { chunkCount: 1 };
			},
			activate: async () => {
				if (heldPhase === 'activation') await hold();
				return { levels: [] };
			},
		});
		const pending = assert.rejects(fixture.service.relinkLinkedAudio('bin-audio', audioFile(), FIRST_LOCATOR), { name: 'AbortError' });
		await entered.promise;
		fixture.setProject({ ...fixture.project, revision: fixture.project.revision + 1, sources: fixture.project.sources.map(source => (
			source.id === 'audio-source' ? { ...source, storageKey: 'replacement-pcm' } : source
		)) });
		release.resolve();
		await pending;
		assert.equal(fixture.order.includes('invalidate'), heldPhase !== 'binding acknowledgement');
		assert.equal(fixture.order.includes('activate'), heldPhase === 'activation');
		assert.equal(fixture.publishCount, 0);
		assert.equal(fixture.missingSourceIds.has('audio-source'), true);
		assert.deepEqual(fixture.releases, []);
	});
}

for (const heldPhase of ['retirement', 'recovery metadata'] as const) {
	for (const change of ['remove audio', 'replace audio', 'unrelated edit'] as const) {
		test(`relink recovery respects ${change} during ${heldPhase}`, async () => {
			const entered = deferred<void>();
			const release = deferred<void>();
			const storageFailure = new Error('Candidate could not publish');
			const hold = () => { entered.resolve(); return release.promise; };
			const fixture = createHarness(heldPhase === 'retirement' ? { retire: hold } : {
				relink: () => { throw storageFailure; },
				metadata: async () => { await hold(); return { chunkCount: 1 }; },
			});
			const finished = fixture.service.relinkLinkedAudio('bin-audio', audioFile(), FIRST_LOCATOR).catch((error: unknown) => error);
			await entered.promise;
			const sources = change === 'remove audio'
				? fixture.project.sources.filter(source => source.id !== 'audio-source')
				: fixture.project.sources.map(source => source.id === 'audio-source'
					? { ...source, storageKey: change === 'replace audio' ? 'replacement-pcm' : source.storageKey }
					: source);
			fixture.setProject({ ...fixture.project, revision: fixture.project.revision + 1, sources });
			release.resolve();
			const error = await finished;
			if (heldPhase === 'retirement') assert.ok(error instanceof Error && error.name === 'AbortError');
			else assert.strictEqual(error, storageFailure);
			assert.equal(fixture.order.includes('activate'), change === 'unrelated edit');
			assert.equal(fixture.publishCount, change === 'unrelated edit' ? 1 : 0);
			assert.deepEqual(fixture.releases, [{ kind: 'audio', ...FIRST_LOCATOR }]);
		});
	}
}
