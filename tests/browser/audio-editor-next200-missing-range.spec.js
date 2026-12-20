/* SPDX-License-Identifier: AGPL-3.0-only */
import { expect, test, toneA, toneB } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, chooseDropdown, chooseFileAction, clipByName, clipField, closeClipProperties,
	closeDialog, commitInput, disableNativeSavePicker, openClipProperties, openExportDialog, readDownloadBytes,
	showClipTimingFields, waitForEditor, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { installLinkedAudioBridge } from './helpers/linked-audio-relink-fixture.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';
import { inspectWavBlobPcm } from '../../src/common/editor/wav-import.js';
import { encodeWav } from '../../src/common/editor/wav.js';

for (const unavailable of [false, true]) test(`selection before a ${unavailable ? 'missing' : 'healthy'} linked original exports its healthy audio`, async ({ page, context }) => {
	test.setTimeout(60_000);
	await installLinkedAudioBridge(page);
	const editor = await bootEditor(page, '/embed/en/');
	await editor.locator('[data-project-bin-input]').setInputFiles(toneB);
	await editor.locator('[data-project-bin-item]').nth(0).getByRole('button', { name: /Add to timeline/u }).click();
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await editor.getByRole('button', { name: 'Link WAV', exact: true }).click();
	await editor.locator('[data-project-bin-item]').nth(1).getByRole('button', { name: /Add to timeline/u }).click();
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	const linked = clipByName(editor, toneA.name), linkedClipId = await linked.getAttribute('data-clip-id');
	expect(linkedClipId).not.toBeNull();
	const timing = await openClipProperties(page, editor, linked);
	await showClipTimingFields(timing);
	// Upstream audio Properties expresses Start in seconds, not project samples.
	await commitInput(clipField(timing, 'startFrame'), '1');
	await closeClipProperties(timing);
	const healthy = clipByName(editor, toneB.name); await healthy.focus(); await healthy.press('Enter');
	const originalDialog = await startSelectionExport(page, editor);
	await expect.poll(() => page.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length)).toBe(1);
	const original = Uint8Array.from(await page.evaluate(() => Array.from(globalThis.__projectBinLinkedAudioFixture.exports[0])));
	await closeDialog(originalDialog);
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	const id = await editor.getAttribute('data-project-id'), url = page.url();
	expect((await persistedProject(page, id)).clips.find(clip => clip.id === linkedClipId).timelineStartFrame).toBe(48_000);
	const reopened = await context.newPage();
	await page.close();
	await installLinkedAudioBridge(reopened, { original: toneA, changed: toneB }, { unavailable });
	await reopened.goto(url);
	const active = await waitForEditor(reopened);
	if (unavailable) {
		const recovery = reopened.getByRole('dialog', { name: 'Project recovery', exact: true });
		await reopened.keyboard.press('Escape');
		await expect(recovery).toBeHidden();
		// Explicitly return to the degraded original to exercise healthy-range export.
		await active.getByRole('tab', { name: 'Untitled project', exact: true }).first().click();
		await expect(recovery).toBeVisible();
		await reopened.keyboard.press('Escape');
		await expect(recovery).toBeHidden();
	}
	await expect(active).toHaveAttribute('data-project-id', id);
	await expect(active).not.toHaveAttribute('data-project-activation-pending', 'true');
	const selected = clipByName(active, toneB.name); await selected.focus(); await selected.press('Enter');
	const dialog = await startSelectionExport(reopened, active);
	await expect.poll(() => reopened.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length), { timeout: 15_000 }).toBe(1);
	const bytes = Uint8Array.from(await reopened.evaluate(() => Array.from(globalThis.__projectBinLinkedAudioFixture.exports[0])));
	const descriptor = await inspectWavBlobPcm(new Blob([bytes]));
	expect(descriptor.frameCount).toBe(38_400); expect(descriptor.sampleRate).toBe(48_000);
	const data = new DataView(bytes.buffer); let energy = 0;
	for (let frame = 1000; frame < 37000; frame++) energy += data.getFloat32(descriptor.dataOffset + frame * descriptor.blockAlign, true) ** 2;
	expect(Math.sqrt(energy / 36000)).toBeGreaterThan(.05);
	const reference = await inspectWavBlobPcm(new Blob([original])), referenceData = new DataView(original.buffer);
	expect(descriptor.channelCount).toBe(reference.channelCount);
	let error = 0;
	for (let frame = 0; frame < descriptor.frameCount; frame++) for (let channel = 0; channel < descriptor.channelCount; channel++) {
		error = Math.max(error, Math.abs(data.getFloat32(descriptor.dataOffset + frame * descriptor.blockAlign + channel * 4, true)
			- referenceData.getFloat32(reference.dataOffset + frame * reference.blockAlign + channel * 4, true)));
	}
	expect(error).toBe(0);
	if (unavailable) {
		await closeDialog(dialog);
		const missing = active.locator(`[data-clip-id="${linkedClipId}"]`); await missing.focus(); await missing.press('Enter');
		const refused = await startSelectionExport(reopened, active);
		await expect(refused.getByRole('alert')).toContainText('Local audio sources are missing.');
		expect(await reopened.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length)).toBe(1);
	}
	await reopened.close();
});

test('Current selection exports exact PCM up to an offline retimed Audition clip', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const xml = `<sesx><session sampleRate="48000" audioChannelType="stereo"><tracks>
		<audioTrack><trackParameters><name>Programme</name></trackParameters>
			<audioClip fileID="programme" name="Programme" startPoint="0" endPoint="24000" sourceInPoint="0" sourceOutPoint="24000"/>
		</audioTrack><audioTrack><trackParameters><name>Offline</name></trackParameters>
			<audioClip fileID="missing" name="Offline" startPoint="24000" endPoint="48000" sourceInPoint="0" sourceOutPoint="12000" offline="true"/>
		</audioTrack></tracks></session><files><file id="programme" relativePath="Programme.wav"/><file id="missing" relativePath="Missing.wav"/></files></sesx>`;
	const chosen = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await chosen).setFiles({ name: 'Selection.sesx', mimeType: 'application/xml', buffer: Buffer.from(xml) });
	const media = page.getByRole('dialog', { name: 'Open Audition session', exact: true });
	const companion = page.waitForEvent('filechooser');
	await media.getByRole('button', { name: 'Choose audio files', exact: true }).click();
	const pcm = [.125, .375].map(value => new Float32Array(24_000).fill(value));
	await (await companion).setFiles({ name: 'Programme.wav', mimeType: 'audio/wav', buffer: Buffer.from(encodeWav(pcm, { sampleRate: 48_000, float: true })) });
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	await waitForProjectActivation(editor);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	const end = editor.getByRole('group', { name: 'Selection end', exact: true });
	await end.locator('.timecode__display').dblclick();
	await end.locator('input').fill('0.5');
	await end.locator('input').press('Enter');
	await expect(end.locator('.timecode__display')).toHaveText('00h00m00.500s');
	const scoped = await startSelectionExport(page, editor, false);
	const download = scoped.locator('[data-export-download]');
	await expect(download).toBeVisible({ timeout: 15_000 });
	const bytes = await readDownloadBytes(page, download);
	const descriptor = await inspectWavBlobPcm(new Blob([bytes]));
	expect([descriptor.sampleRate, descriptor.channelCount, descriptor.frameCount]).toEqual([48_000, 2, 24_000]);
	const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let frame = 0; frame < descriptor.frameCount; frame++) for (let channel = 0; channel < pcm.length; channel++) {
		const sample = data.getFloat32(descriptor.dataOffset + frame * descriptor.blockAlign + channel * 4, true);
		if (sample !== pcm[channel][frame]) throw new Error(`Unexpected exported sample at frame ${frame}, channel ${channel}`);
	}
	await closeDialog(scoped);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	const full = await startSelectionExport(page, editor, false);
	await expect(full.getByRole('alert')).toContainText('Local audio sources are missing.');
});

async function startSelectionExport(page, editor, includeTail = true) {
	const dialog = await openExportDialog(page, editor);
	await chooseDropdown(page, dialog.locator('[data-export-field="output"]'), 'Current selection');
	await chooseDropdown(page, dialog.locator('[data-export-field="bitDepth"]'), '32-bit Float');
	if (!includeTail) await dialog.getByRole('checkbox', { name: /^Include effect tails/u }).uncheck();
	await dialog.getByRole('button', { name: 'Export', exact: true }).click();
	return dialog;
}
