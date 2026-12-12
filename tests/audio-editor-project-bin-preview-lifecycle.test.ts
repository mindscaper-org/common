/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { clipFixture, createHarness, createPreviewEngine, projectFixture } from './helpers/project-bin-service-harness.ts';

for (const missingKind of ['video', 'audio'] as const) {
	test(`an unavailable ${missingKind} preview leaves the current audition playing`, async () => {
		const current = clipFixture({ id: 'existing', sourceId: 'live', binItemId: 'live-item' });
		const unavailable = clipFixture({
			id: 'unavailable', sourceId: 'missing', kind: missingKind, binItemId: 'missing-item',
		});
		const harness = createHarness(projectFixture({ projectBinClips: [current, unavailable] }));
		await harness.service.playPauseProjectBinClip(current.id);
		const previous = harness.preview;
		const stoppingBeforeRefusal = harness.playbackStopCount;
		harness.missingSourceIds.add('missing');

		await assert.rejects(harness.service.playPauseProjectBinClip(unavailable.id), /Local sources missing/);
		assert.equal(harness.preview, previous);
		assert.equal(harness.preview?.state, 'playing');
		assert.equal(harness.playbackStopCount, stoppingBeforeRefusal);
	});
}

for (const disposalFails of [false, true]) {
	test(`preview disposal joins a failed stop, disposal failure=${disposalFails}`, async () => {
		const engine = createPreviewEngine(Promise.resolve());
		const harness = createHarness(projectFixture({
			projectBinClips: [clipFixture({ id: 'preview', binItemId: 'item' })],
		}), { previewEngine: engine });
		await harness.service.playPauseProjectBinClip('preview');
		const stopError = new Error('Preview stop failed.'), disposalError = new Error('Engine disposal failed.');
		const disposeEngine = engine.dispose;
		engine.stop = () => { throw stopError; };
		engine.dispose = async () => {
			await disposeEngine?.();
			if (disposalFails) throw disposalError;
		};
		const disposal = harness.service.stopProjectBinPreview({ dispose: true });
		await assert.rejects(disposal, (error: unknown) => disposalFails
			? error instanceof AggregateError && error.errors[0] === stopError && error.errors[1] === disposalError
			: error === stopError);
		assert.equal(engine.disposeCalls, 1);
		assert.equal(harness.preview, null);
	});
}
