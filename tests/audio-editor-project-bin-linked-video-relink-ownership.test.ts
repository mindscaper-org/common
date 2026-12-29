/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { changedVideoFile, createHarness, deferred, FIRST_LOCATOR, OLD_BINDING, replacementBinding, videoFile } from './helpers/project-bin-video-relink-harness.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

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

for (const heldPhase of ['timeline', 'preview', 'revocation', 'binding fence'] as const) {
	test(`video relink drops a removed item during ${heldPhase} before committing its binding`, async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const hold = () => { entered.resolve(); return release.promise; };
		let bindingCommitted = false;
		const fixture = createHarness({
			stopTimeline: heldPhase === 'timeline' ? hold : undefined,
			stopPreview: heldPhase === 'preview' ? hold : undefined,
			revoke: heldPhase === 'revocation' ? hold : undefined,
			relink: async (_projectId, _source, _locatorId, options) => {
				if (heldPhase === 'binding fence') await hold();
				options.assertCanPublish();
				bindingCommitted = true;
				return replacementBinding(FIRST_LOCATOR);
			},
		});
		const pending = assert.rejects(fixture.service.relinkLinkedVideo('bin-video', videoFile(), FIRST_LOCATOR), { name: 'AbortError' });
		await entered.promise;
		fixture.setProject({ ...fixture.project, projectBin: { clips: fixture.project.projectBin.clips.filter(clip => clip.id !== 'bin-video') } });
		release.resolve();
		await pending;
		assert.equal(bindingCommitted, false);
		assert.equal(fixture.revokedIds.length, heldPhase === 'revocation' || heldPhase === 'binding fence' ? 1 : 0);
		assert.deepEqual(fixture.releases, [FIRST_LOCATOR]);
	});
}

test('adding audio while a silent changed-content candidate is inspected prevents relink publication', async () => {
	const entered = deferred<void>();
	const release = deferred<void>();
	const fixture = createHarness({ admitCandidate: () => { entered.resolve(); return release.promise; } });
	const pending = assert.rejects(fixture.service.relinkLinkedVideo('bin-solo-video', changedVideoFile(), FIRST_LOCATOR,
		{ allowChangedContent: true }), /requires a silent video item/iu);
	await entered.promise;
	fixture.setProject({ ...fixture.project, projectBin: { clips: [...fixture.project.projectBin.clips, {
		id: 'added-audio', sourceId: 'audio-source', binItemId: 'solo-video-item',
	}] } });
	release.resolve();
	await pending;
	assert.deepEqual(fixture.order, ['binding', 'probe', 'release']);
	assert.deepEqual(fixture.releases, [FIRST_LOCATOR]);
});

for (const change of ['remove item', 'reassign item', 'replace source', 'unrelated edit'] as const) {
	test(`linked video eligibility checks the current item after ${change}`, async () => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const fixture = createHarness({ getBinding: async () => {
			entered.resolve(); await release.promise; return replacementBinding(FIRST_LOCATOR);
		} });
		const eligibility = fixture.service.canRelinkLinkedVideo('bin-solo-video');
		await entered.promise;
		const sources = fixture.project.sources.map(source => source.id === 'video-solo-source' && change === 'replace source'
			? { ...source, storageKey: 'replacement' } : { ...source });
		const clips = fixture.project.projectBin.clips.filter(clip => change !== 'remove item' || clip.id !== 'bin-solo-video')
			.map(clip => change === 'reassign item' && clip.id === 'bin-solo-video'
				? { ...clip, sourceId: 'video-source' } : clip);
		fixture.setProject({ ...fixture.project, sources, projectBin: { clips } });
		release.resolve();
		assert.equal(await eligibility, change === 'unrelated edit');
	});
}

test('video relink admission visits only the selected source at the end of a large inventory', async () => {
	let examined = 0;
	let examinedBeforeProbe = 0;
	const fixture = createHarness({ admitCandidate: () => { examinedBeforeProbe = examined; } });
	const selected = fixture.project.sources.find(source => source.id === 'video-solo-source')!;
	const unrelated = createFixtureArray(4096, (index) => ({ id: `video-${index}`, kind: 'video' as const }));
	const sources = new Proxy([...unrelated, ...fixture.project.sources.filter(source => source !== selected), selected], {
		get(target, property, receiver) {
			if (typeof property === 'string' && /^\d+$/u.test(property)) examined++;
			return Reflect.get(target, property, receiver);
		},
	});
	fixture.setProject({ ...fixture.project, sources });
	assert.equal(await fixture.service.canRelinkLinkedVideo('bin-solo-video'), true);
	const eligibilityReads = examined;
	examined = 0;
	assert.equal(await fixture.service.relinkLinkedVideo('bin-solo-video', changedVideoFile(), FIRST_LOCATOR,
		{ allowChangedContent: true }), selected.id);
	assert.deepEqual({ eligibilityReads, examinedBeforeProbe }, { eligibilityReads: 1, examinedBeforeProbe: 1 });
});

test('video item lookup deduplicates clips and respects the last record for a source ID', async () => {
	const fixture = createHarness();
	const projectBin = { clips: [...fixture.project.projectBin.clips, {
		id: 'same-video-again', sourceId: 'video-solo-source', binItemId: 'solo-video-item',
	}] };
	fixture.setProject({ ...fixture.project, projectBin });
	assert.equal(await fixture.service.canRelinkLinkedVideo('bin-solo-video'), true);
	fixture.setProject({ ...fixture.project, projectBin, sources: [...fixture.project.sources, {
		id: 'video-solo-source', kind: 'audio',
	}] });
	assert.equal(await fixture.service.canRelinkLinkedVideo('bin-solo-video'), false);
	fixture.setProject({ ...fixture.project, projectBin: { clips: [...projectBin.clips, {
		id: 'another-video', sourceId: 'video-source', binItemId: 'solo-video-item',
	}] } });
	assert.equal(await fixture.service.canRelinkLinkedVideo('bin-solo-video'), false);
});

for (const heldPhase of ['binding lookup', 'digest'] as const) {
	for (const change of ['reassigned item', 'unrelated edit'] as const) {
		test(`video classification rechecks a ${change} after ${heldPhase}`, async () => {
			const entered = deferred<void>();
			const release = deferred<void>();
			const hold = () => { entered.resolve(); return release.promise; };
			let digestReads = 0;
			const fixture = createHarness({
				getBinding: async () => {
					if (heldPhase === 'binding lookup') await hold();
					return OLD_BINDING;
				},
				digest: async () => {
					digestReads++;
					if (heldPhase === 'digest') await hold();
					return OLD_BINDING.sha256;
				},
			});
			const pending = fixture.service.classifyLinkedVideoRelink('bin-solo-video', videoFile()).catch((error: unknown) => error);
			await entered.promise;
			const clips = fixture.project.projectBin.clips.map(clip => change === 'reassigned item' && clip.id === 'bin-solo-video'
				? { ...clip, sourceId: 'video-source' } : clip);
			fixture.setProject({ ...fixture.project, projectBin: { clips } });
			release.resolve();
			const result = await pending;
			if (change === 'unrelated edit') assert.equal(result, 'exact-content');
			else assert.ok(result instanceof Error && result.name === 'AbortError');
			assert.equal(digestReads, change === 'reassigned item' && heldPhase === 'binding lookup' ? 0 : 1);
		});
	}
}

for (const heldPhase of ['revocation', 'recovery activation'] as const) {
	for (const change of ['remove', 'replace', 'unrelated'] as const) {
		test(`video relink recovery respects ${change} edits during ${heldPhase}`, async () => {
			const entered = deferred<void>();
			const release = deferred<void>();
			const failure = new Error('Candidate could not publish');
			const hold = () => { entered.resolve(); return release.promise; };
			const fixture = createHarness({
				missing: false,
				revoke: heldPhase === 'revocation' ? async () => { await hold(); throw failure; } : undefined,
				relink: () => { throw failure; },
				activate: async () => {
					if (heldPhase === 'recovery activation') await hold();
					return { mediaUrl: 'soundscaper-app://restored-video' };
				},
			});
			const pending = assert.rejects(fixture.service.relinkLinkedVideo('bin-video', videoFile(), FIRST_LOCATOR), error => error === failure);
			await entered.promise;
			const sourceId = 'video-source';
			fixture.missingSourceIds.add(sourceId);
			const sources = fixture.project.sources.filter(source => change !== 'remove' || source.id !== sourceId)
				.map(source => source.id === sourceId && change === 'replace' ? { ...source, storageKey: 'replacement' } : { ...source });
			fixture.setProject({ ...fixture.project, sources });
			release.resolve();
			await pending;
			assert.equal(fixture.order.includes('activate'), heldPhase === 'recovery activation' || change === 'unrelated');
			assert.equal(fixture.publishCount, change === 'unrelated' ? 1 : 0);
			assert.equal(fixture.missingSourceIds.has(sourceId), change !== 'unrelated');
			assert.deepEqual(fixture.releases, [FIRST_LOCATOR]);
		});
	}
}
