/* SPDX-License-Identifier: AGPL-3.0-only */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { createWavFixture, expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseExportProjectFileAction, chooseFileAction, clipByName, disableNativeSavePicker, downloadBytes, importFiles } from './audio-editor-test-helpers.js';
import { legacyAupFiles } from '../helpers/more200-legacy-aup-file.ts';
import { createFixtureArray } from '../helpers/generated-fixture-arrays.ts';

test('mixed legacy project import keeps a standalone Sun AU recording', async ({ page, browserName }) => {
	test.skip(browserName !== 'webkit', 'The native Sun AU decoder is available in WebKit; Chromium and Firefox refuse this container.');
	const { projectFile, dataFile } = legacyAupFiles('utf-8');
	const bytes = new Uint8Array(await dataFile.arrayBuffer()); const view = new DataView(bytes.buffer);
	for (let index = 0; index < 4800; index++) view.setFloat32(24 + index * 4, -.5);
	const independent = { name: 'Independent.au', mimeType: 'audio/basic', buffer: Buffer.from(bytes) };
	const editor = await bootEditor(page, '/embed/en/');
	await importFiles(editor, [independent]);
	await expect(clipByName(editor, independent.name)).toBeVisible();
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await importFiles(editor, [
		{ name: projectFile.name, mimeType: projectFile.type, buffer: Buffer.from(await projectFile.arrayBuffer()) },
		{ name: dataFile.name, mimeType: dataFile.type, buffer: Buffer.from(await dataFile.arrayBuffer()) }, independent,
	]);
	await expect(editor.locator('.audio-editor-track-row').filter({ hasText: 'Voix 日本語 🎙' })).toBeVisible();
	await expect(clipByName(editor, independent.name)).toBeVisible();
	await expect(editor).toHaveAttribute('data-clip-count', '2');
});

test('opening a legacy AUP folder imports only its referenced audio', async ({ page }, testInfo) => {
	const root = testInfo.outputPath('Selected');
	const blocks = join(root, 'Session_data');
	const independentDirectory = join(root, 'SESSION_DATA');
	await mkdir(blocks, { recursive: true });
	try { await mkdir(independentDirectory); }
	catch (error) {
		if (error.code === 'EEXIST') test.skip(true, 'The filesystem cannot hold case-distinct sibling directories.');
		throw error;
	}
	const { projectFile, dataFile } = legacyAupFiles('utf-8');
	await writeFile(join(blocks, dataFile.name), new Uint8Array(await dataFile.arrayBuffer()));
	await writeFile(join(blocks, 'orphan.au'), new Uint8Array(await dataFile.arrayBuffer()));
	const unrelatedBlock = new Uint8Array(await dataFile.arrayBuffer());
	new DataView(unrelatedBlock.buffer).setFloat32(24, 0.75);
	await writeFile(join(independentDirectory, dataFile.name), unrelatedBlock);
	const independent = createWavFixture({ name: 'Independent.au', frequency: 330, duration: .2, channelCount: 1 });
	await writeFile(join(independentDirectory, independent.name), independent.buffer);
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const choosing = page.waitForEvent('filechooser');
	await editor.locator('[data-aup4-input]').setInputFiles({ name: projectFile.name, mimeType: projectFile.type,
		buffer: Buffer.from((await projectFile.text()).replace(/projname="[^"]+"/u, 'projname="Session_data"')) });
	await (await choosing).setFiles(root);
	await expect(editor.locator('.audio-editor-track-row').filter({ hasText: 'Voix 日本語 🎙' })).toBeVisible();
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(clipByName(editor, independent.name)).toHaveCount(0);
	const downloaded = page.waitForEvent('download');
	await chooseExportProjectFileAction(page, editor);
	const entries = unzipSync(await downloadBytes(await downloaded));
	const project = JSON.parse(strFromU8(entries['project.json']));
	expect(project.clips).toHaveLength(1);
	expect(project.sources).toHaveLength(1);
	const [recording] = project.sources;
	expect(recording).toMatchObject({ frameCount: 4800, sampleRate: 48000, channelCount: 1 });
	const pcm = entries[`audio/${recording.id}.f32c`];
	expect(pcm).toBeDefined();
	const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
	expect(view.getUint32(0, true)).toBe(4800);
	expect(view.getFloat32(4, true)).toBe(0.25);
	expect(view.getFloat32(8, true)).toBe(-0.25);
});

test('opening a partial legacy AUP folder preserves audio on either side of missing companions', async ({ page }, testInfo) => {
	const root = testInfo.outputPath('Recovered_data');
	await mkdir(root, { recursive: true });
	const { dataFile } = legacyAupFiles('utf-8');
	await writeFile(join(root, dataFile.name), new Uint8Array(await dataFile.arrayBuffer()));
	const xml = `<project rate="48000" projname="Recovered_data"><wavetrack name="Voice" rate="48000"><waveclip offset="2">
		<sequence numsamples="9"><waveblock start="0"><simpleblockfile filename="e0000.au" len="2"/></waveblock>
		<waveblock start="2"><simpleblockfile filename="e0001.au" len="3"/></waveblock>
		<waveblock start="5"><pcmaliasblockfile aliasfile="missing-take.wav" aliasstart="4" aliaslen="2" aliaschannel="0"/></waveblock>
		<waveblock start="7"><simpleblockfile filename="e0000.au" len="2"/></waveblock></sequence></waveclip></wavetrack></project>`;
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const choosingProject = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	const chooser = await choosingProject;
	const choosingFolder = page.waitForEvent('filechooser');
	await chooser.setFiles({ name: 'Recovered.aup', mimeType: 'application/x-audacity-project', buffer: Buffer.from(xml) });
	await (await choosingFolder).setFiles(root);
	await expect(editor.getByRole('tab', { name: 'Recovered', exact: true })).toHaveAttribute('aria-selected', 'true');
	await expect(editor.locator('[data-status]')).toContainText('silence for 5 missing audio samples');
	const downloaded = page.waitForEvent('download');
	await chooseExportProjectFileAction(page, editor);
	const entries = unzipSync(await downloadBytes(await downloaded));
	const project = JSON.parse(strFromU8(entries['project.json']));
	expect(project.clips[0]).toMatchObject({ timelineStartFrame: 96_000, durationFrames: 9 });
	expect(project.opaqueExtensions.legacyAupMissingAudioSamples).toBe(5);
	const pcm = entries[`audio/${project.sources[0].id}.f32c`];
	const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
	expect(view.getUint32(0, true)).toBe(9);
	expect(createFixtureArray(9, index => view.getFloat32(4 + index * 4, true)))
		.toEqual([0.25, -0.25, 0, 0, 0, 0, 0, 0.25, -0.25]);
});
