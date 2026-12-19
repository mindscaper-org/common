/* SPDX-License-Identifier: AGPL-3.0-only */
import { strFromU8, unzipSync } from 'fflate';
import { lowClockPcmFixture } from '../helpers/low-clock-pcm-fixture.ts';
import { inspectWavBlobPcm } from '../../src/common/editor/wav-import.js';
import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseDropdown, chooseExportProjectFileAction, chooseNestedCommandAction, clipByName, commitInput, disableNativeSavePicker, downloadBytes, openSourceMonitor, openExportDialog, readDownloadBytes } from './audio-editor-test-helpers.js';

// Both source clocks have exact controller/store/archive PCM custody in Node.
// The unusual 1000 Hz native delivery and physical Source Monitor gesture remain browser witnesses.
for (const rate of [1000]) test(`ordinary ${rate} Hz PCM File Import delivers its full audible extent`, async ({ page }) => {
	test.setTimeout(45_000);
	await disableNativeSavePicker(page); const editor = await bootEditor(page, '/embed/en/');
	await editor.locator('[data-import-input]').setInputFiles({ name: `Original ${rate}.wav`, mimeType: 'audio/wav', buffer: Buffer.from(await lowClockPcmFixture(rate).file.arrayBuffer()) });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	const dialog = await openExportDialog(page, editor);
	await chooseDropdown(page, dialog.locator('[data-export-field="bitDepth"]'), '32-bit Float');
	await dialog.getByRole('button', { name: 'Export', exact: true }).click();
	const link = dialog.locator('[data-export-download]'); await expect(link).toBeVisible({ timeout: 15_000 });
	const wave = await readDownloadBytes(page, link), descriptor = await inspectWavBlobPcm(new Blob([wave]));
	expect(descriptor.sampleRate).toBe(48_000); expect(descriptor.frameCount).toBe(48_000);
	const view = new DataView(wave.buffer, wave.byteOffset, wave.byteLength); let energy = 0;
	for (let frame = 1000; frame < 47000; frame++) energy += view.getFloat32(descriptor.dataOffset + frame * descriptor.blockAlign, true) ** 2;
	expect(Math.sqrt(energy / 46000)).toBeGreaterThan(.05);
});

for (const rate of [1000]) test(`ordinary ${rate} Hz PCM Source monitor supports Invert`, async ({ page }) => {
	test.setTimeout(45_000);
	await disableNativeSavePicker(page); const editor = await bootEditor(page, '/embed/en/');
	const name = `Source ${rate}.wav`;
	await editor.locator('[data-import-input]').setInputFiles({ name, mimeType: 'audio/wav', buffer: Buffer.from(await lowClockPcmFixture(rate).file.arrayBuffer()) });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	const panel = await openSourceMonitor(page, editor, clipByName(editor, name));
	const waveform = panel.getByRole('region', { name: 'Source waveform', exact: true });
	await waveform.focus(); await waveform.press('Control+a');
	await chooseNestedCommandAction(page, editor, 'Effect', ['Special', 'Invert']);
	await expect(editor.locator('[data-status]')).toHaveText('Applied the Audacity effect.', { timeout: 15_000 });
	const saving = page.waitForEvent('download'); await chooseExportProjectFileAction(page, editor);
	const entries = unzipSync(await downloadBytes(await saving)), project = JSON.parse(strFromU8(entries['project.json']));
	const source = project.sources.find(item => item.id === project.clips[0].sourceId);
	expect(source).toMatchObject({ sampleRate: rate, frameCount: rate, channelCount: 1 });
	const pcm = Buffer.from(entries[`audio/${source.id}.f32c`]), expected = lowClockPcmFixture(rate).channel;
	expect(pcm.length).toBe(4 + rate * 4);
	let error = 0;
	for (let frame = 0; frame < rate; frame++) error = Math.max(error, Math.abs(pcm.readFloatLE(4 + frame * 4) + expected[frame]));
	expect(error).toBe(0);
});

test('ordinary 1 kHz PCM Source monitor previews the dragged half-second effect selection', async ({ page }) => {
	await page.addInitScript(() => {
		globalThis.__lowClockAuditions = [];
		const start = AudioBufferSourceNode.prototype.start;
		AudioBufferSourceNode.prototype.start = function (...args) {
			const { buffer, context } = this;
			if (buffer && context instanceof AudioContext) {
				let playbackRate = 1000;
				try { context.createBuffer(1, 1, playbackRate); }
				catch (error) { if (error.name === 'NotSupportedError') playbackRate = context.sampleRate; else throw error; }
				const peak = buffer.getChannelData(0).reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
				globalThis.__lowClockAuditions.push({ playbackRate, bufferRate: buffer.sampleRate, duration: buffer.duration, peak });
			}
			return Reflect.apply(start, this, args);
		};
	});
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const name = 'Source audition.wav';
	await editor.locator('[data-import-input]').setInputFiles({ name, mimeType: 'audio/wav', buffer: Buffer.from(await lowClockPcmFixture(1000).file.arrayBuffer()) });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	const panel = await openSourceMonitor(page, editor, clipByName(editor, name));
	const waveform = panel.getByRole('region', { name: 'Source waveform', exact: true });
	await expect(waveform).toHaveAttribute('data-source-frame-count', '1000');
	const bounds = await waveform.boundingBox();
	expect(bounds).not.toBeNull();
	await page.mouse.move(bounds.x + bounds.width * .25, bounds.y + 80);
	await page.mouse.down();
	await page.mouse.move(bounds.x + bounds.width * .75, bounds.y + 80, { steps: 5 });
	await page.mouse.up();
	await expect(panel.locator('.audio-editor-source-selection')).toBeVisible();
	await chooseNestedCommandAction(page, editor, 'Effect', ['Volume and compression', 'Amplify']);
	const dialog = page.getByRole('dialog', { name: 'Apply effect', exact: true });
	await commitInput(dialog.locator('[data-effect-param="gainDb"] input[type="number"]'), '-6');
	const before = await page.evaluate(() => globalThis.__lowClockAuditions.length);
	await dialog.getByRole('button', { name: 'Preview', exact: true }).click();
	await expect.poll(() => page.evaluate(() => globalThis.__lowClockAuditions.length)).toBe(before + 1);
	const audition = await page.evaluate(index => globalThis.__lowClockAuditions[index], before);
	expect(audition.bufferRate).toBe(audition.playbackRate);
	expect(audition.duration).toBeCloseTo(.5, 2);
	expect(audition.peak).toBeCloseTo(.25 * 10 ** (-6 / 20), 2);
	await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
});
