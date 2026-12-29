/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createEditorExportService } from '../src/common/editor/controller/export/internal/export-service.ts';
import { createEditorTaskProgressCoordinator } from '../src/common/editor/controller/shared/task-progress.ts';
import { createFixture, defaultPlan } from './helpers/export-service-fixture.ts';
import { deferred as createTestDeferred } from './helpers/async-test-control.ts';

function deferred() {
	const { promise, resolve } = createTestDeferred<void>();
	return { promise, resolve };
}

void test('foreground cancellation releases the dialog while an admitted publication finishes without publishing stale state', async () => {
	const fixture = createFixture();
	const taskProgress = createEditorTaskProgressCoordinator();
	const admitted = deferred();
	const completion = deferred();
	const service = createEditorExportService({
		...fixture.runtime, taskProgress,
		fileService: { async createDownload(request: Record<string, unknown>) {
			admitted.resolve();
			await completion.promise;
			return fixture.runtime.fileService.createDownload(request);
		} },
	});
	const exporting = service.handleExportAction('export');
	await admitted.promise;
	assert.equal(taskProgress.cancelActive(), true);
	try {
		assert.equal(taskProgress.getSnapshot(), null);
		assert.equal(fixture.state.exportAbort, null);
		assert.equal(fixture.calls.includes('toggle:false'), true);
	} finally { completion.resolve(); await exporting; }
	assert.equal(fixture.state.exportOutput, null);
	assert.equal(fixture.statuses.some(([, tone]) => tone === 'success'), false);
	assert.equal(fixture.calls.includes('download-cleanup'), true);
});

void test('cancelling late retires staged audio even if download cleanup rejects', async () => {
	const fixture = createFixture();
	fixture.setPlan({ ...defaultPlan(), render: { strategy: 'realtime-stream' } });
	const taskProgress = createEditorTaskProgressCoordinator();
	const retiring = deferred();
	const retired = deferred();
	fixture.state.outputCleanup = () => { retiring.resolve(); return retired.promise; };
	const service = createEditorExportService({
		...fixture.runtime, taskProgress,
		fileService: { async createDownload(request: Record<string, unknown>) {
			const download = await fixture.runtime.fileService.createDownload(request);
			return { ...download, async cleanup() {
				await download.cleanup();
				throw new Error('Temporary download release failed.');
			} };
		} },
	});
	const exporting = service.handleExportAction('export');
	await retiring.promise;
	assert.equal(taskProgress.cancelActive(), true);
	retired.resolve();
	await exporting;

	assert.equal(fixture.calls.filter(call => call === 'download-cleanup').length, 1);
	assert.equal(fixture.calls.filter(call => call === 'sink-remove').length, 1);
	assert.equal(fixture.state.exportOutput, null);
	assert.equal(fixture.statuses.some(([, tone]) => tone === 'success'), false);
});
