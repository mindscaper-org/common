/* SPDX-License-Identifier: AGPL-3.0-only */

import { createWavFixture, expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseNestedCommandAction, clipByName, commitInput,
	importFiles, openParametricEqSelectionEffect, openSourceMonitor } from './audio-editor-test-helpers.js';

test('source effect frequency controls use the selected recording sample rate', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const recording = createWavFixture({ name: 'telephone-recording.wav', sampleRate: 11_025,
		frequency: 1000, duration: 0.8, channelCount: 1 });
	await importFiles(editor, [recording]);
	const properties = await openSourceMonitor(page, editor, clipByName(editor, recording.name));
	const waveform = properties.getByRole('region', { name: 'Source waveform', exact: true });
	await waveform.focus();
	await waveform.press('Control+a');
	await expect(waveform.locator('.audio-editor-source-selection')).toBeVisible();
	await chooseNestedCommandAction(page, editor, 'Effect', ['EQ and filters', 'High-pass filter']);
	const effect = page.getByRole('dialog', { name: 'Apply effect', exact: true });
	const cutoff = effect.getByRole('spinbutton', { name: 'Cutoff frequency', exact: true });
	await commitInput(cutoff, '6000');
	await expect(cutoff).toHaveAttribute('aria-invalid', 'true');
	await commitInput(cutoff, '5512.4');
	await expect(cutoff).toHaveValue('5512.4');
	await effect.getByRole('button', { name: 'Apply to selection', exact: true }).click();
	await expect(effect).toBeHidden({ timeout: 20_000 });
	await expect(editor.locator('[data-status]')).toHaveAttribute('data-state', 'success');
});

test('gain-only Parametric EQ draws the response at a low source sample rate', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const recording = createWavFixture({ name: 'four-kHz-recording.wav', sampleRate: 4_000,
		frequency: 500, duration: 0.8, channelCount: 1 });
	await importFiles(editor, [recording]);
	const properties = await openSourceMonitor(page, editor, clipByName(editor, recording.name));
	const waveform = properties.getByRole('region', { name: 'Source waveform', exact: true });
	await waveform.focus();
	await waveform.press('Control+a');
	await expect(waveform.locator('.audio-editor-source-selection')).toBeVisible();
	const dialog = await openParametricEqSelectionEffect(page, editor);
	const eq = dialog.locator('[data-parametric-eq]');
	const curve = eq.locator('.audio-editor-parametric-eq__response');
	await expect(curve).toHaveAttribute('points', /^0\.00,180\.00 /u);
	await expect(eq.locator('.audio-editor-parametric-eq__frequency-labels span')).toHaveText(['10', '100', '1k', '1.96k']);
	const selectedBand = eq.getByRole('region', { name: 'Selected band', exact: true });
	await selectedBand.getByRole('combobox', { name: 'Type', exact: true }).selectOption('highpass');
	await expect(eq.getByRole('alert')).toHaveText(/Parametric EQ sampleRate must be an integer between 8000 and 768000/u);
	await expect(curve).toHaveCount(0);
	await selectedBand.getByLabel('Band enabled', { exact: true }).uncheck();
	await expect(curve).toHaveAttribute('points', /^0\.00,180\.00 /u);
	await expect(eq.getByRole('alert')).toHaveCount(0);
});
