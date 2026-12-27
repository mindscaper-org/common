/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createVideoSource } from '../src/common/editor/project-media-factory.ts';
import { createVideoTimingAssetPublication, validateVideoTimingAssetBytes } from '../src/common/editor/video-timing-asset.ts';
import { acquireVideoTimingIndex, registeredVideoTimingIndex } from '../src/common/editor/video-source-time.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';
import { clipFixture, createHarness, projectFixture } from './helpers/project-bin-service-harness.ts';

for (const outcome of ['commit', 'cancel', 'refuse'] as const) test(`staged video timing survives temporary visual retirement through ${outcome}`, async () => {
	const target = clipFixture({ id: 'target-video', sourceId: 'original-video', binItemId: 'original', kind: 'video',
		sequenceId: 'sequence', sequenceStartFrame: 0, sequenceFrameCount: 4, sourceInFrame: 0, sourceFrameCount: 4 });
	const candidate = { ...target, id: 'candidate-video', sourceId: 'replacement-video', binItemId: 'replacement' };
	const occurrence = { ...target, id: 'occurrence' };
	const publication = createVideoTimingAssetPublication('34'.repeat(32), {
		timescale: 1_000, presentationTicks: [0n, 40n, 130n, 200n], finalFrameDurationTicks: 70n,
	});
	const original = createVideoSource({ id: target.sourceId, sourceFrameCount: 4, sampleFrameCount: 19_200,
		frameRate: { num: 10, den: 1 }, width: 96, height: 54 });
	const replacement = createVideoSource({ ...original, id: candidate.sourceId, storageKey: candidate.sourceId,
		contentSha256: publication.reference.sourceSha256, timingAsset: publication.reference, sampleFrameCount: 12_960 });
	const index = validateVideoTimingAssetBytes(publication.reference, publication.bytes);
	const base = { ...projectFixture({ clips: [occurrence], projectBinClips: [target], sources: [original] }),
		sequences: [{ id: 'sequence', rate: { num: 10, den: 1 } }] };
	const imported = { ...base, projectBin: { clips: [target, candidate] }, sources: [original, replacement] };
	let visualLease: ReturnType<typeof acquireVideoTimingIndex> | undefined;
	let committedIndex: ReturnType<typeof registeredVideoTimingIndex>;
	const harness = createHarness(base, {
		importProjectBinFile: async (_file, { onImported }) => {
			harness.replaceImportedDocument(imported);
			onImported({ clipId: candidate.id });
			return { clipId: candidate.id };
		},
		awaitVideoSourceActivation: async () => { visualLease = acquireVideoTimingIndex(replacement, index); },
		projectChanged: () => { if (harness.project === base) visualLease?.release(); },
		commit: () => {
			committedIndex = registeredVideoTimingIndex(replacement);
			if (outcome === 'refuse') throw new Error('Rejected replacement');
		},
	});
	try {
		const stage = await harness.service.prepareProjectBinReplacement(target.id, { name: 'replacement.mp4' });
		assert.ok(stage);
		assert.equal(harness.project, base);
		if (outcome === 'cancel') assert.equal(await harness.service.cancelProjectBinReplacement(stage.token), true);
		else {
			if (outcome === 'refuse') assert.throws(() => harness.service.applyProjectBinReplacement(stage.token), /Rejected replacement/);
			else assert.equal(harness.service.applyProjectBinReplacement(stage.token), target.id);
			assert.equal(committedIndex, index);
		}
		await harness.service.cancelAllProjectBinReplacements();
		assert.equal(stage.requiresChoice, true);
		assert.equal(registeredVideoTimingIndex(replacement), undefined);
		assert.deepEqual(harness.deletedMedia, outcome === 'commit' ? [] : [replacement.id]);
	} finally {
		await harness.service.cancelAllProjectBinReplacements();
		visualLease?.release();
	}
});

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

test('superseding a held replacement retires its temporary document before the next import', async () => {
	const firstAdmitted = deferred<void>(), firstRelease = deferred<void>(), secondStarted = deferred<void>();
	const target = clipFixture({ id: 'target', sourceId: 'original', binItemId: 'original-item' });
	const firstClip = clipFixture({ id: 'first', sourceId: 'first-source', binItemId: 'first-item' });
	const secondClip = clipFixture({ id: 'second', sourceId: 'second-source', binItemId: 'second-item' });
	const base = projectFixture({ projectBinClips: [target] });
	const firstImport = projectFixture({ id: base.id, projectBinClips: [target, firstClip] });
	const secondImport = projectFixture({ id: base.id, projectBinClips: [target, secondClip] });
	const firstFile = { name: 'first.wav' };
	let secondBase: typeof base | null = null;
	const harness = createHarness(base, {
		importProjectBinFile: async (file, { onImported }) => {
			if (file === firstFile) {
				harness.replaceImportedDocument(firstImport);
				onImported({ clipId: firstClip.id });
				firstAdmitted.resolve();
				await firstRelease.promise;
				return { clipId: firstClip.id };
			}
			secondBase = harness.project;
			secondStarted.resolve();
			harness.replaceImportedDocument(secondImport);
			onImported({ clipId: secondClip.id });
			return { clipId: secondClip.id };
		},
	});
	const rejected = assert.rejects(harness.service.prepareProjectBinReplacement(target.id, firstFile), { name: 'AbortError' });
	await firstAdmitted.promise;
	const replacing = harness.service.prepareProjectBinReplacement(target.id, { name: 'second.wav' });
	const waitsForFirst = await remainsPending(secondStarted.promise);
	firstRelease.resolve();
	const [stage] = await Promise.all([replacing, rejected]);
	assert.ok(stage);
	assert.ok(waitsForFirst);
	assert.equal(secondBase, base);
	assert.equal(harness.project, base);
	assert.deepEqual(harness.deletedSources, ['first-source']);
	assert.equal(await harness.service.cancelProjectBinReplacement(stage.token), true);
	assert.deepEqual(harness.deletedSources, ['first-source', 'second-source']);
});

for (const projectSwitch of [false, true]) test(`a queued replacement stays cancelled, project switch=${projectSwitch}`, async () => {
	const firstAdmitted = deferred<void>(), firstRelease = deferred<void>();
	const target = clipFixture({ id: 'target', sourceId: 'original', binItemId: 'original-item' });
	const temporary = clipFixture({ id: 'temporary', sourceId: 'new-source', binItemId: 'temporary-item' });
	const base = projectFixture({ projectBinClips: [target] });
	const imported = projectFixture({ id: base.id, projectBinClips: [target, temporary] });
	const incoming = projectFixture({ id: 'incoming', projectBinClips: [target] });
	let imports = 0;
	const harness = createHarness(base, {
		importProjectBinFile: async (_file, { onImported }) => {
			imports += 1;
			harness.replaceImportedDocument(imported);
			onImported({ clipId: temporary.id });
			firstAdmitted.resolve();
			await firstRelease.promise;
			return { clipId: temporary.id };
		},
	});
	const cancelled = assert.rejects(harness.service.prepareProjectBinReplacement(target.id, { name: 'first.wav' }), { name: 'AbortError' });
	await firstAdmitted.promise;
	const queued = assert.rejects(harness.service.prepareProjectBinReplacement(target.id, { name: 'second.wav' }), { name: 'AbortError' });
	if (projectSwitch) harness.switchProject(incoming);
	const teardown = projectSwitch ? Promise.resolve() : harness.service.cancelAllProjectBinReplacements();
	firstRelease.resolve();
	await Promise.all([cancelled, queued, teardown]);
	assert.equal(harness.project, projectSwitch ? incoming : base);
	assert.deepEqual(harness.deletedSources, ['new-source']);
	assert.equal(harness.importing, false);
	assert.equal(imports, 1);
});
