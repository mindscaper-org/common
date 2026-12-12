/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createEditorExportService } from '../src/common/editor/controller/export/internal/export-service.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createFixture } from './helpers/export-service-fixture.ts';

for (const heldStep of ['file reply', 'prior output cleanup'] as const) test(`late cancellation preserves the buffered WAV receipt during ${heldStep}`, async () => {
	const held = deferred<void>(), release = deferred<void>();
	const fixture = createFixture();
	if (heldStep === 'prior output cleanup') fixture.state.outputCleanup = async () => { held.resolve(); await release.promise; };
	let bytes: number | undefined;
	const service = createEditorExportService({
		...fixture.runtime,
		fileService: {
			...fixture.runtime.fileService,
			async saveFile(request: { readonly blob: Blob }) {
				bytes = request.blob.size;
				if (heldStep === 'file reply') { held.resolve(); await release.promise; }
				return { fileName: 'Selected mix.wav', method: 'desktop', size: bytes };
			},
		},
	});

	const saving = service.handleExportAction('start', { format: 'wav', saveToFile: true });
	try {
		await Promise.race([held.promise, saving.then(() => assert.fail('The buffered save was never held.'))]);
		await service.handleExportAction('cancel');
	} finally { release.resolve(); await saving; }

	assert.ok(bytes && bytes > 44);
	assert.deepEqual(await saving, { fileName: 'Selected mix.wav', method: 'desktop', size: bytes, mimeType: 'audio/wav', url: null });
	assert.equal(fixture.state.exportOutput, null);
	assert.deepEqual(fixture.errors, []);
	assert.equal(fixture.statuses.some(([status]) => status === 'Done'), false);
});
