/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test, toneA, captionLabels, readFile } from './audio-editor-test-fixtures.js';
import {
	bootEditor, chooseCommandAction, chooseFileAction, chooseNestedCommandAction,
	collectClientErrors, disableNativeSavePicker, importFiles, registerAudioEditorHooks,
	trackNameText, waitForEditor, waitForProjectActivation,
} from './audio-editor-test-helpers.js';
import { chooseExportFormat } from './helpers/export-format-selection.js';
import { persistedClipsByName } from './helpers/complex-editing-workflows.js';
import { installLinkedAudioBridge } from './helpers/linked-audio-relink-fixture.js';
import { createDeterministicAvFixture } from './fixtures/deterministic-av-media.js';
import { readDawprojectArchive } from '../../src/common/editor/dawproject-archive.ts';
import { dawprojectMediaReferences, parseDawprojectDocument } from '../../src/common/editor/dawproject-import.ts';
import { assertPcmChannelsEqual } from '../helpers/assert-pcm-samples.ts';
import { readWavePcm } from '../helpers/read-wave-pcm.ts';
import { zipSync } from 'fflate';

test.describe('label and interchange exporters', () => {
	registerAudioEditorHooks();
	test('TXT and WebVTT import through File > Import and each survive reload', async ({ page }) => {
		const caseTimeout = test.info().timeout;
		test.setTimeout(caseTimeout * 2);
		const errors = collectClientErrors(page);
		let editor = await bootEditor(page, '/embed/en/');
		let first = true;
		for (const fixture of [
			{
				name: 'audacity-labels.txt', mimeType: 'text/plain',
				text: '0.125\t0.750\tTXT intro\n1.000\t1.500\tTXT outro\n',
				titles: ['TXT intro', 'TXT outro'],
			},
			{
				name: 'browser-labels.vtt', mimeType: 'text/vtt',
				text: 'WEBVTT\n\nintro\n00:00:00.250 --> 00:00:01.500\nVTT intro\n\noutro\n00:00:02.000 --> 00:00:03.250\nVTT outro\n',
				titles: ['VTT intro', 'VTT outro'],
			},
		]) await test.step(fixture.name, async () => {
			if (!first) {
				const previousId = await editor.getAttribute('data-project-id');
				await editor.getByRole('button', { name: 'New project', exact: true }).click();
				await expect(editor).not.toHaveAttribute('data-project-id', previousId);
				await waitForProjectActivation(editor);
				await expect(editor.locator('[data-label-id]')).toHaveCount(0);
			}
			first = false;
			const choosingFile = page.waitForEvent('filechooser');
			await chooseFileAction(page, editor, 'Import');
			await (await choosingFile).setFiles({
				name: fixture.name, mimeType: fixture.mimeType, buffer: Buffer.from(fixture.text),
			});
			await expect(editor.locator('[data-status]')).toHaveText('Imported 2 label(s).');
			await expect(editor.locator('[data-label-track] [data-label-id]')).toHaveCount(2);
			await expect(editor.locator('[data-label-track] [data-label-id]')).toContainText(fixture.titles);
			await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
			await page.reload();
			editor = await waitForEditor(page);
			await expect(editor.locator('[data-label-track] [data-label-id]')).toHaveCount(2);
			await expect(editor.locator('[data-label-track] [data-label-id]')).toContainText(fixture.titles);
			expect(errors).toEqual([]);
		}, { timeout: caseTimeout });
	});

	test('TXT, SRT, WebVTT and Podcast label exports retain cue text and timing', async ({ page }) => {
		const caseTimeout = test.info().timeout;
		test.setTimeout(caseTimeout * 4);
		const errors = collectClientErrors(page);
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/');
		await importFiles(editor, [captionLabels]);
		for (const [label, extension] of [
			['As Audacity TXT', 'txt'], ['As SubRip (SRT)', 'srt'],
			['As WebVTT', 'vtt'], ['As Podcast 2.0 chapters (JSON)', 'json'],
		]) await test.step(label, async () => {
			await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export labels']);
			const dialog = page.getByRole('dialog', { name: 'Export labels', exact: true });
			await chooseExportFormat(page, dialog, label);
			const downloadPromise = page.waitForEvent('download');
			await dialog.getByRole('button', { name: 'Export labels', exact: true }).click();
			const download = await downloadPromise;
			expect(download.suggestedFilename()).toMatch(new RegExp(`\\.${extension}$`));
			const text = (await readFile(await download.path(), 'utf8')).replace(/^\uFEFF/, '');
			if (extension === 'json') {
				const document = JSON.parse(text);
				expect(document).toEqual({
					version: '1.2.0',
					chapters: [
						{ startTime: 0.25, title: 'Intro caption' },
						{ startTime: 2, title: 'Outro caption' },
					],
				});
			} else if (extension === 'txt') {
				expect(text).toBe('0.25\t1.5\tIntro caption\n2\t3.25\tOutro caption\n');
			} else {
				const separator = extension === 'srt' ? ',' : '.';
				expect(text).toBe([
					...(extension === 'vtt' ? ['WEBVTT', ''] : []),
					'1',
					`00:00:00${separator}250 --> 00:00:01${separator}500`,
					'Intro caption',
					'',
					'2',
					`00:00:02${separator}000 --> 00:00:03${separator}250`,
					'Outro caption',
					'',
				].join('\n'));
			}
			await expect(dialog).toBeHidden();
			expect(errors).toEqual([]);
		}, { timeout: caseTimeout });
	});

	test('DAWproject exports embedded audio and reopens as an editable project', async ({ page }) => {
		await disableNativeSavePicker(page);
		const errors = collectClientErrors(page);
		const editor = await bootEditor(page, '/embed/en/');
		await importFiles(editor, [toneA]);
		const trackName = await trackNameText(editor).first().textContent();
		const downloadPromise = page.waitForEvent('download');
		await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export DAWproject']);
		const download = await downloadPromise;
		expect(download.suggestedFilename()).toMatch(/\.dawproject$/);
		const bytes = await readFile(await download.path());
		const archive = await readDawprojectArchive(new Blob([bytes]));
		try {
			expect(archive.projectXml).toContain('<Audio');
			const audioPath = archive.entryNames.find((name) => name.endsWith('.wav'));
			expect(audioPath).toBeTruthy();
			expect((await archive.readEntry(audioPath)).size).toBeGreaterThan(1000);
		} finally { await archive.close(); }
		const chooser = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await chooser).setFiles({ name: 'roundtrip.dawproject', mimeType: 'application/zip', buffer: bytes });
		await expect(editor.locator('[data-status]')).toHaveText('DAWproject imported.');
		await expect(editor).toHaveAttribute('data-clip-count', '1');
		await expect(trackNameText(editor).first()).toHaveText(trackName);
		expect(errors).toEqual([]);
	});

	test('DAWproject File Open and Export retain custom track and clip RGB with their audio', async ({ page }) => {
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/');
		const project = `<Project version="1.0">
			<Structure><Track id="t1" name="Custom colour" contentType="audio" color="#123456"><Channel id="c1" role="regular"/></Track></Structure>
			<Arrangement><Lanes timeUnit="seconds"><Lanes track="t1"><Clips>
				<Clip time="0.25" duration="0.4" name="Interview take" color="#654321"><Audio channels="1" duration="0.8" sampleRate="48000">
					<File path="audio/take.wav"/>
				</Audio></Clip>
			</Clips></Lanes></Lanes><Markers timeUnit="seconds"><Marker time="0.25" name="Intro" color="#9996fc"/>
				<Marker time="0.50" name="Outro" color="#078ABC"/></Markers></Arrangement>
		</Project>`;
		const input = zipSync({ 'project.xml': Buffer.from(project), 'audio/take.wav': toneA.buffer });
		const chooser = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await chooser).setFiles({ name: 'Colors.dawproject', mimeType: 'application/zip', buffer: Buffer.from(input) });
		await expect(editor.locator('[data-status]')).toHaveText('DAWproject imported.');
		await expect(editor).toHaveAttribute('data-clip-count', '1');
		const downloading = page.waitForEvent('download');
		await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export DAWproject']);
		const download = await downloading;
		const archive = await readDawprojectArchive(new Blob([await readFile(await download.path())]));
		try {
			const document = parseDawprojectDocument(archive.projectXml, archive.metadataXml);
			expect(document.tracks.find(track => track.name === 'Custom colour')?.color).toBe('#123456');
			expect(archive.projectXml).toMatch(/<Clip\b[^>]*\bcolor="#654321"/u);
			expect(archive.projectXml).toMatch(/<Marker\b[^>]*\bcolor="#9996FC"/u);
			expect(archive.projectXml).toMatch(/<Marker\b[^>]*\bcolor="#078ABC"/u);
			const [reference] = dawprojectMediaReferences(document);
			const wave = await archive.readEntry(reference.path);
			assertPcmChannelsEqual(readWavePcm(new Uint8Array(await wave.arrayBuffer())).channels,
				readWavePcm(toneA.buffer).channels, 'DAWproject custom RGB');
		} finally { await archive.close(); await download.delete(); }
	});

	test('DAWproject File Open reads BOM-marked UTF-16 project and metadata XML', async ({ page }) => {
		const editor = await bootEditor(page, '/embed/en/');
		const title = 'Été 世界';
		const declaration = '\uFEFF<?xml version="1.0" encoding="UTF-16"?>';
		const project = Buffer.from(`${declaration}<Project version="1.0"><Structure/><Arrangement/></Project>`, 'utf16le');
		const metadata = Buffer.from(`${declaration}<MetaData><Title>${title}</Title></MetaData>`, 'utf16le').swap16();
		const choosing = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await choosing).setFiles({ name: 'utf16.dawproject', mimeType: 'application/zip',
			buffer: Buffer.from(zipSync({ 'project.xml': project, 'metadata.xml': metadata })),
		});
		await expect(editor.getByRole('tab', { name: title, exact: true })).toHaveAttribute('aria-selected', 'true');
	});

	test('DAWproject File Open keeps the arrangement when optional metadata cannot be parsed', async ({ page }) => {
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/');
		const project = `<Project version="1.0">
			<Structure><Track id="t1" name="Dialogue" contentType="audio"><Channel id="c1" role="regular"/></Track></Structure>
			<Arrangement><Lanes timeUnit="seconds"><Lanes track="t1"><Clips>
				<Clip time="0.25" duration="0.5" name="Verified Take"><Audio channels="1" duration="0.8" sampleRate="48000">
					<File path="audio/voice.wav"/>
				</Audio></Clip>
			</Clips></Lanes></Lanes></Arrangement>
		</Project>`;
		const choosing = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await choosing).setFiles({ name: 'Dialogue recovery.dawproject', mimeType: 'application/zip',
			buffer: Buffer.from(zipSync({ 'project.xml': Buffer.from(project), 'audio/voice.wav': toneA.buffer,
				'metadata.xml': Buffer.from('<MetaData><Title>Unfinished metadata') })),
		});
		await expect(editor.getByRole('tab', { name: 'Dialogue recovery', exact: true })).toHaveAttribute('aria-selected', 'true');
		await waitForProjectActivation(editor);
		const id = await editor.getAttribute('data-project-id');
		await expect.poll(async () => (await persistedClipsByName(page, id, 'Verified Take'))
			.map(({ timelineStartFrame, durationFrames }) => [timelineStartFrame, durationFrames])).toEqual([[12_000, 24_000]]);

		await chooseCommandAction(page, editor, 'File', 'Delivery Report');
		const report = page.getByRole('dialog', { name: 'Delivery Report', exact: true });
		await expect(report.getByText('path: metadata.xml, reason: xml', { exact: true })).toBeVisible();
		await report.getByLabel('Close', { exact: true }).click();

		const downloading = page.waitForEvent('download');
		await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export DAWproject']);
		const bytes = await readFile(await (await downloading).path());
		const archive = await readDawprojectArchive(new Blob([bytes]));
		try {
			const document = parseDawprojectDocument(archive.projectXml, archive.metadataXml);
			expect(document.metadata.title).toBe('Dialogue recovery');
			const [reference] = dawprojectMediaReferences(document);
			const wave = await archive.readEntry(reference.path);
			assertPcmChannelsEqual(readWavePcm(new Uint8Array(await wave.arrayBuffer())).channels,
				readWavePcm(toneA.buffer).channels, 'DAWproject optional metadata recovery');
		} finally { await archive.close(); }
	});

	for (const offline of ['missing', 'damaged']) test(`DAWproject File Open and Export retain a ${offline} edit alongside embedded audio`, async ({ page }) => {
		await disableNativeSavePicker(page);
		let editor = await bootEditor(page, '/embed/en/');
		const project = `<Project version="1.0">
			<Structure><Track id="t1" name="Dialogue" contentType="audio"><Channel id="c1" role="regular"/></Track></Structure>
			<Arrangement><Lanes timeUnit="seconds"><Lanes track="t1"><Clips>
				<Clip time="0.5" duration="0.25" name="Offline Take"><Audio channels="1" duration="1" sampleRate="48000">
					<File path="audio/offline.wav"/>
				</Audio></Clip>
				<Clip time="1" duration="0.25" name="Healthy Take"><Audio channels="1" duration="0.8" sampleRate="48000">
					<File path="audio/present.wav"/>
				</Audio></Clip>
			</Clips></Lanes></Lanes></Arrangement>
		</Project>`;
		const lostAudio = Buffer.from(toneA.buffer);
		const members = { 'project.xml': Buffer.from(project), 'audio/present.wav': toneA.buffer,
			...(offline === 'damaged' ? { 'audio/offline.wav': lostAudio } : {}) };
		const input = Buffer.from(zipSync(members, { level: 0 }));
		if (offline === 'damaged') {
			const lastCopy = input.lastIndexOf(lostAudio);
			expect(lastCopy).toBeGreaterThan(input.indexOf(lostAudio));
			input[lastCopy + 80] ^= 1;
		}
		const choosing = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await choosing).setFiles({ name: 'Offline.dawproject', mimeType: 'application/zip',
			buffer: input,
		});
		await expect(editor.locator('[data-status]')).toHaveText('DAWproject imported.');
		await expect(editor).toHaveAttribute('data-clip-count', '2');
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
		if (offline === 'damaged') {
			await chooseCommandAction(page, editor, 'File', 'Delivery Report');
			const importReport = page.getByRole('dialog', { name: 'Delivery Report', exact: true });
			await expect(importReport.getByText('path: audio/offline.wav', { exact: false })).toBeVisible();
			await expect(importReport.getByText('The archive audio failed its integrity check.', { exact: false })).toBeAttached();
			await importReport.getByLabel('Close', { exact: true }).click();
		}
		await page.reload();
		editor = await waitForEditor(page);
		await expect(editor).toHaveAttribute('data-clip-count', '2');
		await expect(trackNameText(editor).first()).toHaveText('Dialogue');
		await waitForProjectActivation(editor);
		const downloading = page.waitForEvent('download');
		await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export DAWproject']);
		const bytes = await readFile(await (await downloading).path());
		await expect(editor.locator('[data-status]')).toHaveText('DAWproject exported with offline audio. See the Delivery Report for details.');
		await chooseCommandAction(page, editor, 'File', 'Delivery Report');
		const report = page.getByRole('dialog', { name: 'Delivery Report', exact: true });
		await expect(report).toContainText('Offline audio was kept as an external file reference.');
		await report.getByLabel('Close', { exact: true }).click();
		await expect(report).toBeHidden();

		const archive = await readDawprojectArchive(new Blob([bytes]));
		try {
			const [external, embedded] = dawprojectMediaReferences(parseDawprojectDocument(archive.projectXml));
			expect(external.external).toBe(true);
			expect(external.path).toMatch(/^offline-audio\//u);
			expect(archive.entryNames).not.toContain(external.path);
			expect(embedded.external).toBe(false);
			const wave = await archive.readEntry(embedded.path);
			assertPcmChannelsEqual(readWavePcm(new Uint8Array(await wave.arrayBuffer())).channels,
				readWavePcm(toneA.buffer).channels, 'DAWproject re-export');
		} finally { await archive.close(); }

		const reopening = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await reopening).setFiles({ name: 'Offline roundtrip.dawproject', mimeType: 'application/zip', buffer: bytes });
		await expect(editor.locator('[data-status]')).toHaveText('DAWproject imported.');
		await expect(editor).toHaveAttribute('data-clip-count', '2');
		await expect(editor.getByRole('group', { name: /Offline Take clip, starts at 0\.5 seconds/u })).toBeVisible();
		const reopenedId = await editor.getAttribute('data-project-id');
		await expect.poll(async () => (await persistedClipsByName(page, reopenedId, 'Offline Take'))
			.map(({ timelineStartFrame, durationFrames }) => [timelineStartFrame, durationFrames])).toEqual([[24_000, 12_000]]);
	});

	test('DAWproject File Open retains exact PCM after temporary storage refuses a writer', async ({ page }) => {
		const project = `<Project version="1.0">
			<Structure><Track id="voice" name="Dialogue" contentType="audio"><Channel id="main" role="regular"/></Track></Structure>
			<Arrangement><Lanes timeUnit="seconds"><Lanes track="voice"><Clips>
				<Clip time="0.25" duration="0.5" name="Voice"><Audio channels="1" duration="0.8" sampleRate="48000">
					<File path="audio/voice.wav"/>
				</Audio></Clip>
			</Clips></Lanes></Lanes></Arrangement>
		</Project>`;
		const input = Buffer.from(zipSync({ 'project.xml': Buffer.from(project), 'audio/voice.wav': toneA.buffer }));
		const inputPath = '/__e2e-dawproject-temporary-storage.dawproject';
		await page.route(`**${inputPath}`, route => route.fulfill({ contentType: 'application/zip', body: input }));
		await installLinkedAudioBridge(page, undefined, { audioOnly: true, projectRead: {
			id: 'd'.repeat(48), name: 'Temporary storage fallback.dawproject', size: input.byteLength,
			mimeType: 'application/zip', url: inputPath, readProfile: 'materialized-v1',
		} });
		await page.addInitScript(() => {
			const state = { refusals: 0, removed: 0 };
			Object.defineProperty(globalThis, '__dawprojectTemporaryStorage', { value: state, configurable: true });
			const getDirectory = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
			FileSystemDirectoryHandle.prototype.getDirectoryHandle = async function (name, options) {
				const directory = await getDirectory.call(this, name, options);
				if (name !== 'soundscaper-dawproject-import') return directory;
				return {
					async getFileHandle(fileName, fileOptions) {
						await directory.getFileHandle(fileName, fileOptions);
						return { async createWritable() {
							state.refusals++;
							throw new DOMException('The temporary import disk is full.', 'QuotaExceededError');
						} };
					},
					async removeEntry(fileName) {
						await directory.removeEntry(fileName);
						state.removed++;
					},
				};
			};
		});
		const editor = await bootEditor(page, '/embed/en/');
		await chooseFileAction(page, editor, 'Open');
		await expect(editor.locator('[data-status]')).toHaveText('DAWproject imported.');
		await expect(editor).toHaveAttribute('data-clip-count', '1');
		await waitForProjectActivation(editor);
		expect(await page.evaluate(() => globalThis.__dawprojectTemporaryStorage)).toEqual({ refusals: 1, removed: 1 });
		const id = await editor.getAttribute('data-project-id');
		await expect.poll(async () => (await persistedClipsByName(page, id, 'Voice'))
			.map(({ timelineStartFrame, durationFrames }) => [timelineStartFrame, durationFrames])).toEqual([[12_000, 24_000]]);

		await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export DAWproject']);
		await expect.poll(() => page.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length)).toBe(1);
		const bytes = Uint8Array.from(await page.evaluate(() => Array.from(globalThis.__projectBinLinkedAudioFixture.exports[0])));
		const archive = await readDawprojectArchive(new Blob([bytes]));
		try {
			const [reference] = dawprojectMediaReferences(parseDawprojectDocument(archive.projectXml));
			expect(reference.external).toBe(false);
			const wave = await archive.readEntry(reference.path);
			assertPcmChannelsEqual(readWavePcm(new Uint8Array(await wave.arrayBuffer())).channels,
				readWavePcm(toneA.buffer).channels, 'DAWproject temporary storage fallback');
		} finally { await archive.close(); }
	});

	test('EDL, OpenTimelineIO and FCPXML write the visible video clip and its timing', async ({ page }) => {
		const caseTimeout = 60_000;
		test.setTimeout(caseTimeout * 3);
		const errors = collectClientErrors(page);
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/framescaper/embed/en/');
		await importFiles(editor, [createDeterministicAvFixture('interchange.webm')]);
		for (const [label, extension] of [
			['Export edit list (EDL)', 'edl'], ['Export OpenTimelineIO', 'otio'], ['Export FCPXML', 'fcpxml'],
		]) await test.step(label, async () => {
			const downloadPromise = page.waitForEvent('download');
			await chooseNestedCommandAction(page, editor, 'File', ['Export other', label]);
			const download = await downloadPromise;
			expect(download.suggestedFilename()).toMatch(new RegExp(`\\.${extension}$`));
			const text = await readFile(await download.path(), 'utf8');
			if (extension === 'edl') {
				expect(text).toMatch(/FCM: NON-DROP FRAME/);
				expect(text).toMatch(/001\s+\S+\s+V\s+C\s+\d{2}:\d{2}:\d{2}:\d{2}/);
			} else if (extension === 'otio') {
				const document = JSON.parse(text);
				expect(document.OTIO_SCHEMA).toBe('Timeline.1');
				const clips = document.tracks.children.find((track) => track.kind === 'Video').children;
				expect(clips).toHaveLength(1);
				expect(clips[0].OTIO_SCHEMA).toBe('Clip.1');
				expect(clips[0].source_range.duration.value / clips[0].source_range.duration.rate).toBeCloseTo(32 / 15, 1);
				expect(clips[0].media_reference.target_url).toBeTruthy();
			} else {
				expect(text).toContain('<fcpxml');
				expect(text).toContain('<asset-clip');
				expect(text).toContain('interchange.webm');
			}
			expect(errors).toEqual([]);
		}, { timeout: caseTimeout });
	});
});
