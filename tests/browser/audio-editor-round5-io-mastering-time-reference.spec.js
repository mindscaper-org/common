/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test } from './audio-editor-test-fixtures.js';
import { encodeWav } from '../../src/common/editor/wav.js';
import { parseBextPayload } from '../../src/common/editor/broadcast-wave.ts';
import { parseRiffMarkers } from '../../src/common/editor/riff-markers.js';
import {
	bootEditor, chooseCommandAction, chooseDropdown, closeDialog, disableNativeSavePicker,
	importFiles, openExportDialog, readDownloadBytes,
} from './audio-editor-test-helpers.js';
import { chooseExportFormat } from './helpers/export-format-selection.js';
import { createFixtureSamples } from '../helpers/generated-fixture-arrays.ts';

test('a reordered mastering BWF timestamps its first delivered source sample', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const recording = encodeWav([createFixtureSamples(48_000, index => (
		0.2 * Math.sin(index * Math.PI * 2 * (index < 24_000 ? 440 : 880) / 48_000)
	))], { sampleRate: 48_000, bitDepth: 16, bext: { timeReference: '480000', description: 'Two production takes' },
		markers: [
			{ id: 1, sampleOffset: 6_000, sampleLength: 12_000, label: 'Earlier take' },
			{ id: 2, sampleOffset: 24_000, sampleLength: 12_000, label: 'Later take' },
		],
	});
	await importFiles(editor, [{ name: 'two-production-takes.wav', mimeType: 'audio/wav', buffer: Buffer.from(recording) }]);
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	await chooseCommandAction(page, editor, 'Tools', 'Mastering sequences');
	const mastering = page.getByRole('dialog', { name: 'Mastering sequences', exact: true });
	await mastering.getByRole('button', { name: 'New sequence', exact: true }).click();
	const form = mastering.getByRole('form', { name: 'Sequence name', exact: true });
	await form.getByRole('textbox').fill('Later first');
	await form.getByRole('button', { name: 'Sequence name', exact: true }).click();
	for (const label of ['Later take', 'Earlier take']) {
		await mastering.getByRole('combobox', { name: 'Add region', exact: true }).selectOption({ label });
		await mastering.getByRole('button', { name: 'Add region', exact: true }).click();
	}
	await expect(mastering.getByRole('region', { name: 'Entries' }).getByRole('form')).toHaveCount(2);
	await closeDialog(mastering);
	const dialog = await openExportDialog(page, editor);
	await chooseDropdown(page, dialog.locator('[data-export-field="output"]'), 'Later first');
	await chooseExportFormat(page, dialog, 'Broadcast WAV (BWF)');
	await dialog.getByRole('button', { name: 'Export', exact: true }).click();
	const link = dialog.locator('[data-export-download]');
	await expect(link).toBeVisible({ timeout: 20_000 });
	const bytes = await readDownloadBytes(page, link);
	const chunks = riffChunks(bytes);
	const format = new DataView(chunks.get('fmt ').buffer, chunks.get('fmt ').byteOffset, chunks.get('fmt ').byteLength);
	expect(format.getUint32(4, true)).toBe(48_000);
	const pcm = chunks.get('data');
	const blockAlign = format.getUint16(12, true);
	expect(pcm.byteLength / blockAlign).toBe(24_000);
	// The first region actually contains the later take's 880 Hz recording.
	const sampleBytes = format.getUint16(14, true) / 8;
	let crossings = 0;
	for (let frame = 1_201; frame < 6_000; frame++) {
		const sign = index => pcm[index * blockAlign + sampleBytes - 1] >= 128;
		if (sign(frame - 1) && !sign(frame)) crossings++;
	}
	expect(crossings * 10).toBeGreaterThanOrEqual(870);
	expect(crossings * 10).toBeLessThanOrEqual(890);
	expect(parseBextPayload(chunks.get('bext')).metadata.timeReference).toBe('504000');
});

test('an unstamped mastering BWF keeps its lead-in and a deliberately entered zero keeps its clock', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const sampleRate = 48_000;
	const leadIn = 4_800;
	const regionFrames = 12_000;
	const regionName = 'Take at project zero';
	const recording = encodeWav([new Float32Array(regionFrames).fill(0.25)], {
		sampleRate, bitDepth: 16, dither: 'none',
		markers: [{ id: 1, sampleOffset: 0, sampleLength: regionFrames, label: regionName }],
	});
	await importFiles(editor, [{ name: 'untimestamped-take.wav', mimeType: 'audio/wav', buffer: Buffer.from(recording) }]);
	await chooseCommandAction(page, editor, 'Tools', 'Mastering sequences');
	const mastering = page.getByRole('dialog', { name: 'Mastering sequences', exact: true });
	await mastering.getByRole('button', { name: 'New sequence', exact: true }).click();
	const form = mastering.getByRole('form', { name: 'Sequence name', exact: true });
	await form.getByRole('textbox').fill('Master with lead-in');
	await form.getByRole('button', { name: 'Sequence name', exact: true }).click();
	await mastering.getByRole('combobox', { name: 'Add region', exact: true }).selectOption({ label: regionName });
	await mastering.getByRole('button', { name: 'Add region', exact: true }).click();
	const entry = mastering.getByRole('form', { name: regionName, exact: true });
	const gapLabel = 'Gap before (frames)';
	const gap = entry.getByRole('group', { name: gapLabel, exact: true });
	await gap.locator('.timecode__display').dblclick();
	const gapInput = gap.getByRole('textbox', { name: gapLabel, exact: true });
	await gapInput.fill('00:00:00.100');
	await gapInput.press('Enter');
	await entry.getByRole('button', { name: 'Apply changes', exact: true }).click();
	await expect(mastering.getByText('Delivered length: 16800', { exact: true })).toBeVisible();
	await closeDialog(mastering);

	const startExport = async () => {
		const dialog = await openExportDialog(page, editor);
		await chooseDropdown(page, dialog.locator('[data-export-field="output"]'), 'Master with lead-in');
		await chooseExportFormat(page, dialog, 'Broadcast WAV (BWF)');
		return dialog;
	};
	const anchored = await startExport();
	await anchored.getByRole('button', { name: 'Metadata', exact: true }).click();
	const metadata = page.getByRole('dialog', { name: 'Metadata', exact: true });
	await metadata.getByRole('tab', { name: 'BEXT', exact: true }).click();
	const clock = metadata.getByRole('textbox', { name: 'Time reference (samples)', exact: true });
	await expect(clock).toHaveValue('0');
	await clock.press('Enter');
	await metadata.getByRole('button', { name: 'Done', exact: true }).click();
	await anchored.getByRole('button', { name: 'Export', exact: true }).click();
	const midnight = 'The mastering lead-in would place the first BWF sample before midnight.';
	const refusal = editor.getByRole('alert').filter({ hasText: midnight });
	await expect(refusal).toBeVisible();
	await anchored.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(anchored).toBeHidden();
	await editor.getByRole('region', { name: 'Unknown error', exact: true }).getByRole('button', { name: 'Close', exact: true }).click();

	const relative = await startExport();
	await relative.getByRole('button', { name: 'Export', exact: true }).click();
	const link = relative.locator('[data-export-download]');
	await expect(link).toBeVisible({ timeout: 20_000 });
	const chunks = riffChunks(await readDownloadBytes(page, link));
	const format = chunks.get('fmt ');
	const blockAlign = new DataView(format.buffer, format.byteOffset, format.byteLength).getUint16(12, true);
	const pcm = chunks.get('data');
	expect(pcm.byteLength / blockAlign).toBe(leadIn + regionFrames);
	expect(pcm.subarray(0, leadIn * blockAlign).every(byte => byte === 0)).toBe(true);
	expect(pcm.subarray((leadIn + 256) * blockAlign, (leadIn + 257) * blockAlign).some(byte => byte !== 0)).toBe(true);
	expect(parseRiffMarkers(chunks.get('cue '))?.[0]?.sampleOffset).toBe(leadIn);
	expect(parseBextPayload(chunks.get('bext')).metadata.timeReference).toBe('0');
});

function riffChunks(bytes) {
	const chunks = new Map();
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let offset = 12; offset + 8 <= bytes.byteLength;) {
		const size = view.getUint32(offset + 4, true);
		chunks.set(new TextDecoder().decode(bytes.subarray(offset, offset + 4)), bytes.subarray(offset + 8, offset + 8 + size));
		offset += 8 + size + (size & 1);
	}
	return chunks;
}
