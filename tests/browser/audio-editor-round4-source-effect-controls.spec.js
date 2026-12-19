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

test('Parametric EQ draws the active cut and flat response at a low source sample rate', async ({ page }) => {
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
	const flatResponse = await curve.getAttribute('points');
	await expect(eq.locator('.audio-editor-parametric-eq__frequency-labels span')).toHaveText(['10', '100', '1k', '1.96k']);
	const selectedBand = eq.getByRole('region', { name: 'Selected band', exact: true });
	const frequency = selectedBand.getByRole('spinbutton', { name: 'Frequency (Hz)', exact: true });
	await commitInput(frequency, '250');
	await selectedBand.getByRole('combobox', { name: 'Type', exact: true }).selectOption('highpass');
	await expect(curve).toHaveAttribute('points', /^0\.00,360\.00 /u);
	await expect(frequency).toHaveValue('250');
	await expect(eq.locator('.audio-editor-parametric-eq__frequency-labels span')).toHaveText(['10', '100', '1k', '1.96k']);
	const points = (await curve.getAttribute('points'))?.split(' ') ?? [];
	expect(points).toHaveLength(320);
	const cutoffIndex = Math.round(Math.log(250 / 10) / Math.log(1960 / 10) * 319);
	const cutoffY = Number(points[cutoffIndex]?.split(',')[1]);
	expect(cutoffY).toBeGreaterThan(196);
	expect(cutoffY).toBeLessThan(200);
	await expect(eq.getByRole('alert')).toHaveCount(0);
	const enabled = selectedBand.getByRole('checkbox', { name: 'Band enabled', exact: true });
	await enabled.uncheck();
	await expect(enabled).not.toBeChecked();
	await expect.poll(() => curve.getAttribute('points')).toBe(flatResponse);
	await expect(frequency).toHaveValue('250');
	await expect(eq.getByRole('alert')).toHaveCount(0);
});

test('Source Editor previews gain and active Parametric EQ on a 1 kHz recording', async ({ page }) => {
	await page.addInitScript(() => {
		window.__sourceEqPreviewStarts = [];
		const start = AudioBufferSourceNode.prototype.start;
		AudioBufferSourceNode.prototype.start = function (...args) {
			const result = start.apply(this, args);
			if (this.buffer?.duration === 6) {
				const bufferRate = this.buffer.sampleRate;
				const samples = this.buffer.getChannelData(0).subarray(bufferRate / 4, bufferRate / 2);
				const energy = samples.reduce((sum, value) => sum + value * value, 0) / samples.length;
				window.__sourceEqPreviewStarts.push({ bufferRate, playbackRate: this.context.sampleRate, energy, offset: args[1] ?? 0 });
			}
			return result;
		};
	});
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const recording = createWavFixture({ name: 'one-kHz-recording.wav', sampleRate: 1_000,
		frequency: 80, duration: 6, channelCount: 1 });
	await importFiles(editor, [recording]);
	const properties = await openSourceMonitor(page, editor, clipByName(editor, recording.name));
	const waveform = properties.getByRole('region', { name: 'Source waveform', exact: true });
	await waveform.focus();
	await waveform.press('Control+a');
	await expect(waveform.locator('.audio-editor-source-selection')).toBeVisible();
	const dialog = await openParametricEqSelectionEffect(page, editor);
	const output = dialog.locator('.audio-editor-parametric-eq__output').getByRole('spinbutton');
	await commitInput(output, '-6');
	const preview = dialog.getByRole('button', { name: 'Preview', exact: true });
	const stop = dialog.getByRole('button', { name: 'Stop preview', exact: true });
	const band = dialog.getByRole('region', { name: 'Selected band', exact: true });
	const audition = band.getByRole('button', { name: 'Audition', exact: true });
	await expect(audition).toBeDisabled();
	await preview.click();
	await expect(stop).toBeVisible();
	await expect.poll(() => page.evaluate(() => window.__sourceEqPreviewStarts.some(({ bufferRate, playbackRate }) => (
		bufferRate === playbackRate && playbackRate > 1_000
	)))).toBe(true);
	const gainPreview = await page.evaluate(() => window.__sourceEqPreviewStarts.at(-1));
	await audition.click();
	const stopAudition = band.getByRole('button', { name: 'Stop audition', exact: true });
	await expect(stopAudition).toBeVisible();
	const gainAudition = await page.evaluate(() => window.__sourceEqPreviewStarts.at(-1));
	expect(gainAudition.energy).not.toBe(gainPreview.energy);
	expect(gainAudition.offset).toBeGreaterThan(0);
	await commitInput(output, '0');
	await stopAudition.click();
	await expect(audition).toBeVisible();
	const resumedGain = await page.evaluate(() => window.__sourceEqPreviewStarts.at(-1));
	expect(resumedGain.energy).toBe(gainPreview.energy);
	expect(resumedGain.offset).toBeGreaterThanOrEqual(gainAudition.offset);
	await expect(stop).toBeVisible();
	await stop.click();
	await expect(preview).toBeVisible();
	await expect(audition).toBeDisabled();

	await band.getByRole('combobox', { name: 'Type', exact: true }).selectOption('lowpass');
	await band.getByRole('combobox', { name: 'Slope', exact: true }).selectOption('48');
	const frequency = band.getByLabel('Frequency (Hz)', { exact: true });
	await commitInput(frequency, '60');
	await preview.click();
	await expect(stop).toBeVisible();
	await expect(audition).toBeEnabled();
	const firstEnergy = await page.evaluate(() => window.__sourceEqPreviewStarts.at(-1)?.energy);
	expect(firstEnergy).toBeGreaterThan(0);
	await audition.click();
	await expect(stopAudition).toBeVisible();
	const isolatedEnergy = await page.evaluate(() => window.__sourceEqPreviewStarts.at(-1)?.energy);
	expect(isolatedEnergy).toBeGreaterThan(firstEnergy * 5);
	await stopAudition.click();
	await expect(audition).toBeVisible();
	expect(await page.evaluate(() => window.__sourceEqPreviewStarts.at(-1)?.energy)).toBe(firstEnergy);
	await commitInput(frequency, '230');
	await expect(preview).toBeVisible();
	await preview.click();
	await expect(stop).toBeVisible();
	const revisedEnergy = await page.evaluate(() => window.__sourceEqPreviewStarts.at(-1)?.energy);
	expect(revisedEnergy).toBeGreaterThan(firstEnergy * 5);
	await expect(dialog.getByRole('alert')).toHaveCount(0);
	await stop.click();
});
