/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, chooseFileAction, closeDialog, importFiles, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { writeDawprojectArchive } from '../../src/common/editor/dawproject-archive.ts';
import { encodeWav } from '../../src/common/editor/wav.js';
import { createFixtureArray } from '../helpers/generated-fixture-arrays.ts';

for (const consecutive of [false, true]) test(`Find clipping ${consecutive ? 'finds real' : 'ignores alternating isolated'} channel runs`, async ({ page }) => {
	const channels = [new Float32Array(4_800), new Float32Array(4_800)];
	for (let index = 0; index < 6; index++) channels[consecutive ? Math.floor(index / 3) : index % 2][100 + index] = 1.25;
	const editor = await bootEditor(page, '/embed/en/');
	await importFiles(editor, [{ name: 'Stereo peaks.wav', mimeType: 'audio/wav',
		buffer: Buffer.from(encodeWav(channels, { sampleRate: 48_000, bitDepth: 32, float: true, dither: false })) }]);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseCommandAction(page, editor, 'Analyze', 'Find clipping');
	const report = page.getByRole('dialog', { name: 'Find clipping', exact: true }).locator('[data-analysis-report="clipping"]');
	await expect(report).toBeVisible();
	await expect(report.locator('li')).toHaveCount(consecutive ? 1 : 0);
	if (!consecutive) await expect(report).toContainText('No clipping regions');
});

test('Analyze menu measures spectrum and clipping on a 12-channel master', async ({ page }) => {
	const sampleRate = 48_000;
	const frames = 6_144;
	const duration = frames / sampleRate;
	const channels = createFixtureArray(12, () => new Float32Array(frames));
	const last = channels[11];
	for (let frame = 0; frame < frames; frame++) last[frame] = .5 * Math.sin(2 * Math.PI * 750 * frame / sampleRate);
	last.fill(1.25, 3_000, 3_005);
	const recordings = [
		{ id: 'wide', name: 'Wide recording', channels },
		{ id: 'other', name: 'Quiet recording', channels: [new Float32Array(frames)] },
	];
	const structure = recordings.map(({ id, name, channels }) => `<Track id="${id}" name="${name}" contentType="audio">
		<Channel id="${id}-channel" role="regular" destination="master" audioChannels="${channels.length}"/></Track>`).join('');
	const lanes = recordings.map(({ id, name, channels }) => `<Lanes track="${id}"><Clips><Clip time="0" duration="${duration}" name="${name}">
		<Audio channels="${channels.length}" sampleRate="${sampleRate}" duration="${duration}"><File path="${id}.wav"/></Audio></Clip></Clips></Lanes>`).join('');
	const archive = await writeDawprojectArchive({
		projectXml: `<Project version="1.0"><Application name="Analysis fixture" version="1"/><Structure>${structure}
			<Track id="master-track" name="Master" contentType="audio"><Channel id="master" role="master" audioChannels="12"/></Track>
			</Structure><Arrangement><Lanes timeUnit="seconds">${lanes}</Lanes></Arrangement></Project>`,
		metadataXml: '<MetaData/>',
		files: recordings.map(({ id, channels }) => ({ path: `${id}.wav`, blob: new Blob([encodeWav(channels, { sampleRate, bitDepth: 32, float: true })]) })),
	});
	const editor = await bootEditor(page, '/embed/en/');
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await choosing).setFiles({ name: 'Wide analysis.dawproject', mimeType: 'application/zip', buffer: Buffer.from(await archive.arrayBuffer()) });
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	await waitForProjectActivation(editor);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseCommandAction(page, editor, 'Analyze', 'Plot spectrum');
	const spectrum = page.getByRole('dialog', { name: 'Plot spectrum', exact: true });
	await expect(spectrum.locator('[data-analysis-scope]')).toHaveAttribute('data-analysis-scope', 'master');
	await expect(spectrum.locator('[data-analysis-report="spectrum"]')).toContainText('750.0 Hz');
	await closeDialog(spectrum);
	await chooseCommandAction(page, editor, 'Analyze', 'Find clipping');
	const clipping = page.getByRole('dialog', { name: 'Find clipping', exact: true }).locator('[data-analysis-report="clipping"]');
	await expect(clipping.locator('li')).toHaveCount(1);
	await expect(clipping.locator('li')).toContainText('0.063');
});
