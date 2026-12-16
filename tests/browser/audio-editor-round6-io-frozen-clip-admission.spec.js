/* SPDX-License-Identifier: AGPL-3.0-only */

import { unzipSync } from 'fflate';
import { inspectWavBlobPcm } from '../../src/common/editor/wav-import.js';
import { expect, test, toneA } from './audio-editor-test-fixtures.js';
import {
	addRackEffect, bootEditor, chooseDropdown, chooseNestedCommandAction, clipByName,
	closeDialog, closeEffectsPanel, disableNativeSavePicker, importFiles, openEffectsForTrack,
	openExportDialog, readDownloadBytes,
} from './audio-editor-test-helpers.js';

test('individual clip export renders the editable audio and keeps its track frozen', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [toneA]);
	const effects = await openEffectsForTrack(editor, 1);
	await addRackEffect(page, effects, 'track', 'Feedback delay');
	await closeDialog(page.getByRole('dialog', { name: 'Feedback delay', exact: true }));
	await closeEffectsPanel(effects);
	await clipByName(editor, toneA.name).locator('.clip-header').click();
	await chooseNestedCommandAction(page, editor, 'Window', ['History']);
	const history = editor.locator('[data-workspace-panel="history"] [data-history-list] > li');
	const count = await history.count();
	await chooseNestedCommandAction(page, editor, 'Tracks', ['Freeze', 'Freeze track']);
	await expect(history).toHaveCount(count + 1, { timeout: 10_000 });

	const dialog = await openExportDialog(page, editor);
	await chooseDropdown(page, dialog.locator('[data-export-field="output"]'), 'Individual clips (split by clips)');
	await chooseDropdown(page, dialog.locator('[data-export-field="bitDepth"]'), '16-bit PCM');
	await dialog.getByRole('button', { name: 'Export', exact: true }).click();
	const link = dialog.locator('[data-export-download]');
	await expect(link).toHaveAttribute('download', /\.zip$/u, { timeout: 20_000 });
	const clips = Object.values(unzipSync(await readDownloadBytes(page, link)));
	expect(clips).toHaveLength(1);
	expect((await inspectWavBlobPcm(new Blob([Uint8Array.from(clips[0])]))).bitDepth).toBe(16);
	const audio = await page.evaluate(async data => {
		const context = new AudioContext({ sampleRate: 48_000 });
		try {
			const decoded = await context.decodeAudioData(Uint8Array.from(data).buffer);
			return { frames: decoded.length, peak: decoded.getChannelData(0).reduce((peak, value) => Math.max(peak, Math.abs(value)), 0) };
		} finally { await context.close(); }
	}, Array.from(clips[0]));
	expect(audio.frames).toBe(38_400);
	expect(audio.peak).toBeGreaterThan(.1);

	await closeDialog(dialog);
	await expect(history).toHaveCount(count + 1);
	await clipByName(editor, toneA.name).locator('.clip-header').click();
	await chooseNestedCommandAction(page, editor, 'Tracks', ['Freeze', 'Unfreeze track']);
	await expect(history).toHaveCount(count + 2);
});
