/* SPDX-License-Identifier: AGPL-3.0-only */

import { createWavFixture, expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, disableNativeSavePicker, importFiles, openExportDialog, readDownloadBytes } from './audio-editor-test-helpers.js';
import { exportSamples } from './helpers/round2-audio-export.js';
import { readWavePcm } from '../helpers/read-wave-pcm.ts';

// The integer ratio keeps this a fallback/clock witness, independent of native
// resamplers' fractional-ratio output-length rounding conventions.
test('downloaded native 48kHz and 96kHz WAV assertions retain their 48kHz programme clock', async ({ page }) => {
	const caseTimeout = test.info().timeout;
	test.setTimeout(caseTimeout * 2);
	await page.addInitScript(() => {
		const decode = BaseAudioContext.prototype.decodeAudioData;
		BaseAudioContext.prototype.decodeAudioData = function (...args) {
			if (globalThis.__observeWaveOracle) globalThis.__waveOracleDecodes++;
			return Reflect.apply(decode, this, args);
		};
	});
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [createWavFixture({ name: 'oracle.wav', frequency: 1000, duration: .1, channelCount: 1 })]);
	for (const rate of [48_000, 96_000]) await test.step(`${rate}Hz delivery`, async () => {
		await page.evaluate(() => { globalThis.__waveOracleDecodes = 0; globalThis.__observeWaveOracle = true; });
		const samples = await exportSamples(page, editor, { sampleRate: rate });
		expect(samples).toHaveLength(4800);
		expect(samples.every(Number.isFinite)).toBe(true);
		expect(samples.some(sample => Math.abs(sample) > .1)).toBe(true);
		expect(await page.evaluate(() => globalThis.__waveOracleDecodes)).toBe(rate === 48_000 ? 0 : 1);
	}, { timeout: caseTimeout });
});

test('new Custom channel mapping saves a preset and preserves WAV samples without a separate Apply', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [createWavFixture({ name: 'custom-channel-default.wav', frequency: 1000, duration: .1,
		channelAmplitudes: [0.35, 0.15] })]);
	const dialog = await openExportDialog(page, editor);
	const link = dialog.locator('[data-export-download]');
	const deliver = async () => {
		const previous = await link.getAttribute('href');
		await dialog.getByRole('button', { name: 'Export', exact: true }).click();
		await expect(link).toHaveAttribute('href', /^blob:/u);
		await expect(link).not.toHaveAttribute('href', previous ?? '#');
		return readWavePcm(await readDownloadBytes(page, link));
	};
	const preserved = await deliver();
	await dialog.locator('[data-export-channel-option="custom"] input').check();
	await dialog.getByRole('button', { name: 'Save preset', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Save as new preset', exact: true }).click();
	const naming = page.getByRole('dialog', { name: 'Save as new preset', exact: true });
	await naming.getByRole('textbox', { name: 'Preset name', exact: true }).fill('Default custom channels');
	await naming.getByRole('button', { name: 'Save preset', exact: true }).click();
	await expect(naming).toBeHidden();
	await expect(dialog.locator('[data-delivery-presets]')).toContainText('Default custom channels');
	const custom = await deliver();
	expect(custom.sampleRate).toBe(preserved.sampleRate);
	expect(custom.channels).toEqual(preserved.channels);
});
