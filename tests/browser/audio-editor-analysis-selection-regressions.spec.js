/* SPDX-License-Identifier: AGPL-3.0-only */

import { setClipTimeFrames } from './audio-editor-clip-timing-test-helpers.js';
import { createWavFixture, expect, test, monoTone } from './audio-editor-test-fixtures.js';
import { showClipTimingFields, bootEditor, chooseCommandAction, chooseNestedCommandAction, clipByName, closeClipProperties,
	importFiles, openClipProperties } from './audio-editor-test-helpers.js';
import { chooseTrackMenuAction } from './helpers/track-menu.js';

test('Plot spectrum includes audio after a silent lead-in in the selected range', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [monoTone]);
	const properties = await openClipProperties(page, editor, clipByName(editor, monoTone.name));
	await showClipTimingFields(properties);
	await setClipTimeFrames(properties, 'startFrame', 24000);
	await closeClipProperties(properties);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseCommandAction(page, editor, 'Analyze', 'Plot spectrum');
	const dialog = page.getByRole('dialog', { name: 'Plot spectrum', exact: true });
	await expect(dialog.locator('[data-analysis-report="spectrum"]')).toContainText(/Peak frequency: 4[0-9]{2}\.\d Hz/u);
});

test('Plot spectrum preserves energy in stereo channels with opposite polarity', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [monoTone]);
	const original = clipByName(editor, monoTone.name);
	const row = original.locator('xpath=ancestor::div[@data-track-row][1]');
	await chooseTrackMenuAction(page, editor, row, 'Duplicate track');
	await expect(editor.locator('[data-clip-id]')).toHaveCount(2);
	await editor.locator('[data-clip-id]').nth(1).locator('.clip-header').click();
	await chooseNestedCommandAction(page, editor, 'Effect', ['Special', 'Invert']);
	await expect(editor.locator('[data-status]')).toHaveText('Applied the Audacity effect.', { timeout: 20_000 });
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseTrackMenuAction(page, editor, row, ['Track channels', 'Make stereo track']);
	await expect(editor.locator('[data-clip-id]')).toHaveCount(1);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseCommandAction(page, editor, 'Analyze', 'Plot spectrum');
	const dialog = page.getByRole('dialog', { name: 'Plot spectrum', exact: true });
	await expect(dialog.locator('[data-analysis-report="spectrum"]')).toContainText(/Peak frequency: 4[0-9]{2}\.\d Hz/u);
});

test('Plot spectrum reports the exact peak when its report worker cannot start', async ({ page }) => {
	await page.addInitScript(() => {
		const NativeWorker = globalThis.Worker;
		globalThis.Worker = class extends NativeWorker {
			constructor(url, options) {
				if (options?.name === 'soundscaper-analysis-report') {
					document.documentElement.dataset.reportWorkerUnavailable = 'true';
					throw new DOMException('The report worker is unavailable.', 'NotSupportedError');
				}
				super(url, options);
			}
		};
	});
	const editor = await bootEditor(page, '/embed/en/');
	await importFiles(editor, [createWavFixture({ name: 'Selected passage.wav', frequency: 750, duration: .5, sampleRate: 48_000 })]);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseCommandAction(page, editor, 'Analyze', 'Plot spectrum');
	const dialog = page.getByRole('dialog', { name: 'Plot spectrum', exact: true });
	await expect(page.locator('html')).toHaveAttribute('data-report-worker-unavailable', 'true');
	await expect(dialog.locator('[data-analysis-report="spectrum"]')).toContainText('750.0 Hz');
	await expect(dialog.getByRole('alert')).toHaveCount(0);
});
