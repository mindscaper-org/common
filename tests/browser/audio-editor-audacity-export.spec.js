/* SPDX-License-Identifier: AGPL-3.0-only */

import { writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

import { audacityXmlAttribute, audacityXmlChildren, decodeAudacityBinaryXml } from '../../src/common/editor/audacity-binary-xml.js';
import { decodeAudacitySampleBlock } from '../../src/common/editor/audacity-sample-block.js';
import { exportScapeProject } from '../../src/common/editor/scape-project.js';
import { createProjectStore } from '../../src/common/editor/storage.js';
import { createSoundscaperProject } from '../../src/soundscaper/editor-project.ts';
import { createAup3Fixture } from '../aup3-fixture.js';

import {
	expect,
	monoTone,
	test,
} from './audio-editor-test-fixtures.js';
import {
	bootEditor,
	chooseFileAction,
	chooseNestedCommandAction,
	clipByName,
	closeAup4CompatibilityReport,
	collectClientErrors,
	disableNativeSavePicker,
	downloadBytes,
	importFiles,
	trackNameText,
	waitForProjectActivation,
} from './audio-editor-test-helpers.js';

import { persistedProject } from './helpers/complex-editing-workflows.js';

test('exports AUP3 and AUP4 through the File menu and reopens each physical audio project', async ({ page }, testInfo) => {
	test.setTimeout(180_000);
	const errors = collectClientErrors(page);
	let editor;
	for (const { generation, userVersion } of [
		{ generation: 'aup3', userVersion: 0x03070000 },
		{ generation: 'aup4', userVersion: 0x04000001 },
	]) {
		await test.step(`${generation.toUpperCase()} native SQLite writer and File Open`, async () => {
			if (!editor) {
				await disableNativeSavePicker(page);
				editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
			} else {
				const previousProjectId = await editor.getAttribute('data-project-id');
				await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
				await editor.getByRole('button', { name: 'New project', exact: true }).click();
				await expect(editor).not.toHaveAttribute('data-project-id', previousProjectId);
				await waitForProjectActivation(editor);
				await expect(editor).toHaveAttribute('data-editor-ready', 'true');
				await expect(editor).toHaveAttribute('data-clip-count', '0');
				const projectId = await editor.getAttribute('data-project-id');
				await expect.poll(async () => (await persistedProject(page, projectId))?.sources.length).toBe(0);
			}
			await importFiles(editor, [monoTone]);
			await expect(clipByName(editor, monoTone.name)).toHaveCount(1);

			const originalTrackCount = await editor.getAttribute('data-track-count');
			const originalClipCount = await editor.getAttribute('data-clip-count');
			const originalTrackNames = await trackNameText(editor).allTextContents();
			const downloadPromise = page.waitForEvent('download');
			await chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation.toUpperCase()}`]);
			const download = await downloadPromise;
			expect(download.suggestedFilename().endsWith(`.${generation}`)).toBe(true);
			const bytes = await downloadBytes(download);
			expect(new TextDecoder().decode(bytes.subarray(0, 16))).toBe('SQLite format 3\0');
			expect(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(60)).toBe(userVersion);
			const nativePath = testInfo.outputPath(`Audacity project (export).${generation}`);
			await writeFile(nativePath, bytes);
			const reader = new DatabaseSync(nativePath, { readOnly: true });
			let primary;
			let checkpoint;
			try {
				// A pre-existing reader must not block Audacity's native journal setup.
				reader.exec('BEGIN');
				expect(reader.prepare('SELECT count(*) AS count FROM project').get().count).toBe(1);
				// Audacity 3 and 4 configure both connections this way in DBConnection::OpenStepByStep.
				primary = new DatabaseSync(nativePath);
				expect(primary.prepare("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project') AS present").get().present).toBe(1);
				const safeConfig = 'PRAGMA busy_timeout = 5000; PRAGMA locking_mode = SHARED;'
					+ 'PRAGMA synchronous = NORMAL; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;';
				primary.exec(safeConfig);
				checkpoint = new DatabaseSync(nativePath);
				checkpoint.exec(safeConfig);
				expect(primary.prepare('PRAGMA journal_mode').get().journal_mode).toBe('wal');
				expect(checkpoint.prepare('SELECT count(*) AS count FROM project').get().count).toBe(1);
			} finally {
				checkpoint?.close();
				primary?.close();
				reader.close();
			}

			expect([...bytes.subarray(18, 20)]).toEqual([2, 2]);

			const chooser = page.waitForEvent('filechooser');
			await chooseFileAction(page, editor, 'Open');
			await (await chooser).setFiles({
				name: download.suggestedFilename(),
				mimeType: 'application/x-audacity-project',
				buffer: Buffer.from(bytes),
			});
			await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', {
				timeout: 30_000,
			});
			await expect(editor).toHaveAttribute('data-track-count', originalTrackCount);
			await expect(editor).toHaveAttribute('data-clip-count', originalClipCount);
			await expect(trackNameText(editor)).toHaveText(originalTrackNames);
			await expect(clipByName(editor, monoTone.name.replace(/\.[^.]+$/u, ''))).toHaveCount(1);
			expect(errors).toEqual([]);
		}, { timeout: 90_000 });
	}
});

test('exports master mute on imported audio through both Audacity File menus', async ({ page }, testInfo) => {
	test.setTimeout(60_000);
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [monoTone]);
	const projectId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => (await persistedProject(page, projectId))?.clips
		.some(clip => clip.fadeInFrames > 0 && clip.fadeOutFrames > 0)).toBe(true);
	await chooseNestedCommandAction(page, editor, 'Window', ['Mixer']);
	const mute = editor.locator('.kw-audio-editor__mixer-channel--master').getByRole('button', { name: 'Mute', exact: true });
	await mute.click();
	await expect(mute).toHaveAttribute('aria-pressed', 'true');

	for (const generation of ['AUP3', 'AUP4']) {
		const downloading = page.waitForEvent('download');
		await chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation}`]);
		const path = testInfo.outputPath(`master-muted.${generation.toLowerCase()}`);
		await writeFile(path, await downloadBytes(await downloading));
		const database = new DatabaseSync(path, { readOnly: true });
		try {
			const { dict, doc } = database.prepare('SELECT dict, doc FROM project WHERE id = 1').get();
			const { root } = decodeAudacityBinaryXml(dict, doc);
			const tracks = audacityXmlChildren(root, 'wavetrack').filter(track => audacityXmlChildren(track, 'waveclip').length);
			expect(tracks).toHaveLength(1);
			expect(audacityXmlAttribute(tracks[0], 'mute')).toBe(true);
			expect(audacityXmlAttribute(tracks[0], 'solo')).toBe(false);
			const block = database.prepare('SELECT samples, sampleformat FROM sampleblocks LIMIT 1').get();
			expect(decodeAudacitySampleBlock(block.samples, block.sampleformat).some(sample => sample !== 0)).toBe(true);
		} finally { database.close(); }
		const title = `${generation} Compatibility Report`;
		await editor.getByRole('region', { name: title, exact: true }).getByRole('button', { name: 'View report', exact: true }).click();
		const report = page.getByRole('dialog', { name: title, exact: true });
		await expect(report.getByText('Master mute was applied to the exported audio tracks. The source audio remains available.', { exact: true })).toBeVisible();
		await closeAup4CompatibilityReport(report);
	}
});

test('File Export AUP4 preserves mixed-rate PCM rounded at a half sample', async ({ page }, testInfo) => {
	test.setTimeout(60_000);
	const sampleRate = 48_000;
	const lowRatePcm = new Float32Array(21).fill(.25);
	const companionPcm = Float32Array.of(.125, -.25, .375, -.5);
	const project = createSoundscaperProject({ id: 'mixed-rate-half-sample', title: 'Mixed-rate half sample', sampleRate,
		sources: [{ id: 'slow', storageKey: 'slow', sampleRate: 8_960, frameCount: lowRatePcm.length, channelCount: 1 },
			{ id: 'companion', storageKey: 'companion', sampleRate, frameCount: companionPcm.length, channelCount: 1 }],
		clips: [{ id: 'low-rate-clip', sourceId: 'slow', timelineStartFrame: 9_600, sourceDurationFrames: 21, durationFrames: 113 },
			{ id: 'companion-clip', sourceId: 'companion', timelineStartFrame: 48_000, sourceDurationFrames: 4, durationFrames: 4 }],
		tracks: [{ id: 'track', clipIds: ['low-rate-clip', 'companion-clip'] }],
	});
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: crypto.randomUUID() });
	let archive;
	try {
		for (const [source, pcm] of [[project.sources[0], lowRatePcm], [project.sources[1], companionPcm]]) {
			const writer = await store.beginSourceWrite(source.storageKey, source);
			await writer.write([pcm]);
			await writer.commit();
		}
		archive = (await exportScapeProject(project, store)).blob;
	} finally { await store.close(); }
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const chooser = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await chooser).setFiles({ name: 'Mixed-rate half sample.sscape', mimeType: 'application/zip', buffer: Buffer.from(await archive.arrayBuffer()) });
	await expect(editor).toHaveAttribute('data-project-id', project.id, { timeout: 30_000 });
	await waitForProjectActivation(editor);
	const downloading = page.waitForEvent('download');
	await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export AUP4']);
	const download = await downloading;
	expect(download.suggestedFilename()).toMatch(/\.aup4$/u);
	const path = testInfo.outputPath('mixed-rate.aup4');
	await writeFile(path, await downloadBytes(download));
	const reader = new DatabaseSync(path, { readOnly: true });
	try {
		expect(reader.prepare('PRAGMA user_version').get().user_version).toBe(0x04000001);
		const { dict, doc } = reader.prepare('SELECT dict, doc FROM project WHERE id = 1').get();
		const { root } = decodeAudacityBinaryXml(dict, doc);
		const tracks = audacityXmlChildren(root, 'wavetrack');
		expect(tracks).toHaveLength(1);
		expect(audacityXmlAttribute(tracks[0], 'rate')).toBe(sampleRate);
		const clips = audacityXmlChildren(tracks[0], 'waveclip');
		expect(clips.map(clip => audacityXmlAttribute(clip, 'offset'))).toEqual([.2, 1]);
		for (const [index, expected] of [new Float32Array(113).fill(.25), companionPcm].entries()) {
			const [sequence] = audacityXmlChildren(clips[index], 'sequence');
			expect(audacityXmlAttribute(sequence, 'numsamples')).toBe(expected.length);
			const blocks = audacityXmlChildren(sequence, 'waveblock');
			expect(blocks).toHaveLength(1);
			const { samples, sampleformat } = reader.prepare('SELECT samples, sampleformat FROM sampleblocks WHERE blockid = ?')
				.get(audacityXmlAttribute(blocks[0], 'blockid'));
			expect(decodeAudacitySampleBlock(samples, sampleformat)).toEqual(expected);
		}
	} finally { reader.close(); }
});


test('File Export restores an Audacity cut that opened in Project Bin before time zero', async ({ page }, testInfo) => {
	const samples = Float32Array.of(.25, -.5, .75, -.125);
	const offset = -1.0000078125;
	const trimLeft = 1.25 / 48_000;
	const trimRight = .75 / 48_000;
	const native = await createAup3Fixture({ tracks: [
		{ name: 'Visible track', clips: [{ name: 'Visible clip', samples: [.125], offset: .25 }] },
		{ name: 'Early track', clips: [{ name: 'Early clip', samples, offset, trimLeft, trimRight }] },
	] });
	const errors = collectClientErrors(page);
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const chooser = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await chooser).setFiles({ name: 'Before time zero.aup3', mimeType: 'application/x-audacity-project', buffer: Buffer.from(native) });
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(clipByName(editor, 'Visible clip')).toHaveCount(1);
	await waitForProjectActivation(editor);
	const downloading = page.waitForEvent('download');
	await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export AUP4']);
	const path = testInfo.outputPath('restored-early-cut.aup4');
	await writeFile(path, await downloadBytes(await downloading));
	const reader = new DatabaseSync(path, { readOnly: true });
	try {
		const { dict, doc } = reader.prepare('SELECT dict, doc FROM project WHERE id = 1').get();
		const { root } = decodeAudacityBinaryXml(dict, doc);
		const tracks = audacityXmlChildren(root, 'wavetrack');
		expect(tracks.map(track => audacityXmlAttribute(track, 'name'))).toEqual(['Visible track', 'Early track']);
		const hiddenClips = audacityXmlChildren(tracks[1], 'waveclip');
		expect(hiddenClips).toHaveLength(1);
		const [clip] = hiddenClips;
		expect(['name', 'offset', 'trimLeft', 'trimRight'].map(attribute => audacityXmlAttribute(clip, attribute)))
			.toEqual(['Early clip', offset, trimLeft, trimRight]);
		const [sequence] = audacityXmlChildren(clip, 'sequence');
		const [block] = audacityXmlChildren(sequence, 'waveblock');
		const stored = reader.prepare('SELECT samples, sampleformat FROM sampleblocks WHERE blockid = ?')
			.get(audacityXmlAttribute(block, 'blockid'));
		expect(decodeAudacitySampleBlock(stored.samples, stored.sampleformat)).toEqual(samples);
	} finally { reader.close(); }
	expect(errors).toEqual([]);
});
