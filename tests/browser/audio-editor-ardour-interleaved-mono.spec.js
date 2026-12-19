/* SPDX-License-Identifier: AGPL-3.0-only */
import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, clipByName, disableNativeSavePicker, importFiles, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { exportSamples } from './helpers/round2-audio-export.js';
import { encodeWav } from '../../src/common/editor/wav.js';
import { ardourInterleavedMonoSession } from '../helpers/ardour-interleaved-mono-fixture.ts';

test('Ardour right-channel mono and stereo regions retain separate views of one WAV', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const wave = encodeWav([new Float32Array(4800).fill(.125), new Float32Array(4800).fill(.375)], { sampleRate: 48000, float: true });
	await importFiles(editor, [{ name: 'Channels.ardour', mimeType: 'application/xml', buffer: Buffer.from(ardourInterleavedMonoSession(true, 1)) },
		{ name: 'stereo.wav', mimeType: 'audio/wav', buffer: Buffer.from(wave) }]);
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	await expect(editor).not.toHaveAttribute('data-edit-block-reason', 'importing');
	await waitForProjectActivation(editor);
	const pcm = await exportSamples(page, editor);
	expect(pcm[1000]).toBeCloseTo(.875, 4);
});

test('Ardour imports both cuts when the matching WAV lacks the requested stereo channels', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const xml = ardourInterleavedMonoSession(true);
	const mono = encodeWav([new Float32Array(4800).fill(.125)], { sampleRate: 48000, float: true });
	await importFiles(editor, [
		{ name: 'Channels.ardour', mimeType: 'application/xml', buffer: Buffer.from(xml) },
		{ name: 'stereo.wav', mimeType: 'audio/wav', buffer: Buffer.from(mono) },
	]);
	await waitForProjectActivation(editor);
	await expect(clipByName(editor, 'Left only')).toBeVisible();
	await expect(clipByName(editor, 'Stereo')).toBeVisible();
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');

	await chooseCommandAction(page, editor, 'File', 'Delivery Report');
	const report = page.getByRole('dialog', { name: 'Delivery Report', exact: true });
	await expect(report.getByText('The edit requires channels absent from the matched audio. Its clips retain their timing offline.')).toBeVisible();
});
