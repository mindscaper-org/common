/* SPDX-License-Identifier: AGPL-3.0-only */

import { createWavFixture, expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, clipByName, importFiles } from './audio-editor-test-helpers.js';

test('Plot spectrum analyzes an explicitly selected clip when another track has missing media', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const time = value => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate: 48_000 });
	const tracks = [
		{ name: 'Programme', path: 'programme.wav' },
		{ name: 'Offline', path: 'missing.wav' },
	].map(({ name, path }) => ({ OTIO_SCHEMA: 'Track.1', kind: 'Audio', name, children: [
		{ OTIO_SCHEMA: 'Clip.1', name, source_range: { OTIO_SCHEMA: 'TimeRange.1', start_time: time(0), duration: time(24_000) },
			media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url: path } },
	] }));
	const timeline = { OTIO_SCHEMA: 'Timeline.1', name: 'Offline spectrum', tracks: { OTIO_SCHEMA: 'Stack.1', children: tracks } };
	await importFiles(editor, [{ name: 'spectrum.otio', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(timeline)) },
		createWavFixture({ name: 'programme.wav', duration: .5, frequency: 750, sampleRate: 48_000 })]);
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	await expect(clipByName(editor, 'Offline')).toBeVisible();
	await clipByName(editor, 'Programme').locator('.clip-header').click();
	await chooseCommandAction(page, editor, 'Analyze', 'Plot spectrum');
	const dialog = page.getByRole('dialog', { name: 'Plot spectrum', exact: true });
	await expect(dialog.locator('[data-analysis-scope]')).toHaveAttribute('data-analysis-scope', 'track');
	await expect(dialog.locator('[data-analysis-report="spectrum"]')).toContainText('750.0 Hz');
});
