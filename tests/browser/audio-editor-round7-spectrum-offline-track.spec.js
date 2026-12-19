/* SPDX-License-Identifier: AGPL-3.0-only */

import { createWavFixture, expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, clipByName, importFiles } from './audio-editor-test-helpers.js';

async function openOfflineSpectrum(page, offlineStart = 0) {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const time = value => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate: 48_000 });
	const range = duration => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: time(0), duration: time(duration) });
	const tracks = [
		{ name: 'Programme', path: 'programme.wav', start: 0 },
		{ name: 'Offline', path: 'missing.wav', start: offlineStart },
	].map(({ name, path, start }) => ({ OTIO_SCHEMA: 'Track.1', kind: 'Audio', name, children: [
		...(start ? [{ OTIO_SCHEMA: 'Gap.1', source_range: range(start) }] : []),
		{ OTIO_SCHEMA: 'Clip.1', name, source_range: range(24_000),
			media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url: path } },
	] }));
	const timeline = { OTIO_SCHEMA: 'Timeline.1', name: 'Offline spectrum', tracks: { OTIO_SCHEMA: 'Stack.1', children: tracks } };
	await importFiles(editor, [{ name: 'spectrum.otio', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(timeline)) },
		createWavFixture({ name: 'programme.wav', duration: .5, frequency: 750, sampleRate: 48_000 })]);
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	await expect(clipByName(editor, 'Offline')).toBeVisible();
	return editor;
}

test('Plot spectrum analyzes an explicitly selected clip when another track has missing media', async ({ page }) => {
	const editor = await openOfflineSpectrum(page);
	await clipByName(editor, 'Programme').locator('.clip-header').click();
	await chooseCommandAction(page, editor, 'Analyze', 'Plot spectrum');
	const dialog = page.getByRole('dialog', { name: 'Plot spectrum', exact: true });
	await expect(dialog.locator('[data-analysis-scope]')).toHaveAttribute('data-analysis-scope', 'track');
	await expect(dialog.locator('[data-analysis-report="spectrum"]')).toContainText('750.0 Hz');
	await expect(dialog.locator('polyline title')).toHaveText('Programme');
});

test('Plot spectrum analyzes both tracks within a selection ending at missing media', async ({ page }) => {
	const editor = await openOfflineSpectrum(page, 24_000);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	const end = editor.getByRole('group', { name: 'Selection end', exact: true });
	await end.locator('.timecode__display').dblclick();
	await end.locator('input').fill('0.5');
	await end.locator('input').press('Enter');
	await expect(end.locator('.timecode__display')).toHaveText('00h00m00.500s');
	await chooseCommandAction(page, editor, 'Analyze', 'Plot spectrum');
	const dialog = page.getByRole('dialog', { name: 'Plot spectrum', exact: true });
	await expect(dialog.locator('[data-analysis-scope]')).toHaveAttribute('data-analysis-scope', 'master');
	await expect(dialog.locator('[data-analysis-end-frame]')).toHaveAttribute('data-analysis-end-frame', '24000');
	await expect(dialog.locator('[data-analysis-report="spectrum"]')).toContainText('750.0 Hz');
});
