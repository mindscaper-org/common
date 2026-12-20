/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, readFile, test, toneA } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, chooseFileAction, clipByName, importFiles, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { writeDawprojectArchive } from '../../src/common/editor/dawproject-archive.ts';
import { encodeWav } from '../../src/common/editor/wav.js';

test('reopening Contrast retains its captured measurements and exportable report', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await importFiles(editor, [toneA]);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseCommandAction(page, editor, 'Analyze', 'Contrast');
	const dialog = page.getByRole('dialog', { name: 'Contrast', exact: true });
	await dialog.getByRole('button', { name: 'Measure foreground', exact: true }).click();
	await expect(dialog.locator('[data-analysis-report="contrast"]')).toBeVisible();
	await dialog.getByRole('button', { name: 'Measure background', exact: true }).click();
	await expect(dialog.locator('[data-analysis-report="contrast"]')).toContainText('0.00 dB');
	const measurements = await dialog.locator('[data-analysis-report="contrast"]').innerText();
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();
	await chooseCommandAction(page, editor, 'Analyze', 'Contrast');
	await expect(dialog.locator('[data-analysis-report="contrast"]')).toHaveText(measurements, { useInnerText: true });
	await expect(dialog.getByRole('button', { name: 'Export', exact: true })).toBeEnabled();
});


test('Analyze Contrast exports measurements from a 12-channel master', async ({ page }) => {
	const sampleRate = 48_000;
	const frames = 4_800;
	const duration = frames / sampleRate;
	const recordings = [
		{ id: 'fg', name: 'Wide foreground', scale: 1 },
		{ id: 'bg', name: 'Wide background', scale: 1 / 16 },
	];
	const tracks = recordings.map(({ id, name }) => `<Track id="${id}" name="${name}" contentType="audio">
		<Channel id="${id}-channel" role="regular" destination="master" audioChannels="12"/></Track>`).join('');
	const lanes = recordings.map(({ id, name }) => `<Lanes track="${id}"><Clips><Clip time="0" duration="${duration}" name="${name}">
		<Audio channels="12" sampleRate="${sampleRate}" duration="${duration}"><File path="${id}.wav"/></Audio></Clip></Clips></Lanes>`).join('');
	const archive = await writeDawprojectArchive({
		projectXml: `<Project version="1.0"><Application name="Contrast fixture" version="1"/><Structure>${tracks}
			<Track id="master-track" name="Master" contentType="audio"><Channel id="master" role="master" audioChannels="12"/></Track>
			</Structure><Arrangement><Lanes timeUnit="seconds">${lanes}</Lanes></Arrangement></Project>`,
		metadataXml: '<MetaData/>',
		files: recordings.map(({ id, scale }) => {
			const channels = Array.from({ length: 12 }, () => new Float32Array(frames));
			channels[0].fill(.25 * scale);
			channels[11].fill(-.5 * scale);
			return { path: `${id}.wav`, blob: new Blob([encodeWav(channels, { sampleRate, bitDepth: 32, float: true })]) };
		}),
	});
	const editor = await bootEditor(page, '/embed/en/');
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await choosing).setFiles({ name: 'Wide Contrast.dawproject', mimeType: 'application/zip', buffer: Buffer.from(await archive.arrayBuffer()) });
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	await waitForProjectActivation(editor);
	const [foregroundMute, backgroundMute] = recordings.map(({ name }) => clipByName(editor, name)
		.locator('xpath=ancestor::div[@data-track-row]').getByRole('button', { name: 'Mute', exact: true }));
	await backgroundMute.click();
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseCommandAction(page, editor, 'Analyze', 'Contrast');
	const dialog = page.getByRole('dialog', { name: 'Contrast', exact: true });
	const report = dialog.locator('[data-analysis-report="contrast"]');
	await dialog.getByRole('button', { name: 'Measure foreground', exact: true }).click();
	await expect(report).toContainText('Foreground RMS: -15.8 dBFS');
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();
	await foregroundMute.click();
	await backgroundMute.click();
	await chooseCommandAction(page, editor, 'Analyze', 'Contrast');
	await expect(report).toContainText('Foreground RMS: -15.8 dBFS');
	await dialog.getByRole('button', { name: 'Measure background', exact: true }).click();
	await expect(report).toContainText('Background RMS: -39.9 dBFS');
	await expect(report).toContainText('Difference: 24.08 dB');
	await expect(report).toContainText('Contrast meets the recommended 20 dB difference.');
	const downloading = page.waitForEvent('download');
	await dialog.getByRole('button', { name: 'Export', exact: true }).click();
	const download = await downloading;
	const saved = JSON.parse(await readFile(await download.path(), 'utf8'));
	const expectedRms = Math.sqrt((.25 ** 2 + .5 ** 2) / 12);
	expect(saved.result).toBeNull();
	expect(saved.report.foreground.rmsAmplitude).toBeCloseTo(expectedRms, 14);
	expect(saved.report.background.rmsAmplitude).toBeCloseTo(expectedRms / 16, 14);
});
