/* SPDX-License-Identifier: AGPL-3.0-only */

import { unzipSync } from 'fflate';
import { expect, test, monoTone } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseFileAction, chooseNestedCommandAction, disableNativeSavePicker,
	downloadBytes, importFiles } from './audio-editor-test-helpers.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';
import { writeDawprojectArchive } from '../../src/common/editor/dawproject-archive.ts';
import { encodeWav } from '../../src/common/editor/wav.js';

// Node owns the tempo data matrix; retain the browser input's upper boundary.
const bpm = 1_000;
test(`native DAWproject download and Open retain ordinary authored ${bpm} BPM`, async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/en/', { showProjectBin: false });
	await page.locator('[data-sidebar] [data-workspace-select]').selectOption('music');
	await importFiles(editor, [monoTone]);
	const tempo = editor.locator('[data-action-id="playback-bpm"] input');
	await expect(tempo).toHaveAttribute('max', '1000');
	await tempo.fill(String(bpm));
	await tempo.press('Enter');
	await editor.getByRole('button', { name: 'Musical timeline', exact: true }).click();
	const musical = page.getByRole('dialog', { name: 'Musical timeline', exact: true });
	await expect(musical.getByRole('form', { name: 'Tempo event 1', exact: true }).locator('[name="bpmNum"]')).toHaveValue(String(bpm));
	await page.keyboard.press('Escape');
	const downloading = page.waitForEvent('download');
	await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export DAWproject']);
	const download = await downloading;
	const fileName = download.suggestedFilename();
	let bytes;
	try { bytes = await downloadBytes(download); } finally { await download.delete(); }
	const projectXml = new TextDecoder().decode(unzipSync(bytes)['project.xml']);
	expect(projectXml).toMatch(new RegExp(`<Tempo[^>]*value="${bpm}"`, 'u'));
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await choosing).setFiles({ name: fileName, mimeType: 'application/zip', buffer: Buffer.from(bytes) });
	await expect(editor.locator('[data-status]')).toContainText('DAWproject imported', { timeout: 30_000 });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(tempo).toHaveValue(String(bpm));
	const advertisedMaximum = Number(projectXml.match(/<Tempo[^>]*max="([^"]+)"/u)?.[1]);
	expect(advertisedMaximum).toBeGreaterThanOrEqual(bpm);
});

test('File Open places a DAWproject cut and marker through a seconds-linear tempo ramp', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { defaultWorkspace: true });
	const xml = `<Project version="1.0"><Transport><Tempo unit="bpm" value="60" id="tempo"/></Transport>
		<Structure><Track id="voice" name="Voice" contentType="audio"><Channel role="regular"/></Track></Structure>
		<Arrangement><Lanes timeUnit="beats" track="voice"><Clips><Clip time="2" duration="1" contentTimeUnit="seconds">
		<Audio timeUnit="seconds" duration="2"><File path="voice.wav"/></Audio></Clip></Clips></Lanes>
		<Markers timeUnit="beats"><Marker time="6" name="Ramp end"/></Markers>
		<TempoAutomation timeUnit="seconds" unit="bpm"><Target parameter="tempo"/>
		<RealPoint time="0" value="60" interpolation="linear"/><RealPoint time="4" value="120"/></TempoAutomation></Arrangement></Project>`;
	const audio = new Blob([encodeWav([new Float32Array(96_000).fill(.25)], { sampleRate: 48_000, float: true })]);
	const archive = await writeDawprojectArchive({ projectXml: xml, metadataXml: '<MetaData><Title>Imported tempo ramp</Title></MetaData>',
		files: [{ path: 'voice.wav', blob: audio }] });
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await choosing).setFiles({ name: 'Ramped.dawproject', mimeType: 'application/zip', buffer: Buffer.from(await archive.arrayBuffer()) });
	await expect(editor.getByRole('tab', { name: 'Imported tempo ramp', exact: true })).toHaveAttribute('aria-selected', 'true');
	const id = await editor.getAttribute('data-project-id');
	await expect.poll(() => persistedProject(page, id)).toMatchObject({
		clips: [{ timelineStartFrame: Math.round((Math.sqrt(32) - 4) * 48_000) }],
		timelineAnnotations: [{ positionFrame: 192_000, name: 'Ramp end' }],
		tempoMap: { mode: 'sampleLocked' },
	});
});
