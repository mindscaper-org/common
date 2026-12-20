import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js';

import { createWavFixture, expect, test } from './audio-editor-test-fixtures.js';
import {
	bootEditor,
	collectClientErrors,
	chooseExportProjectFileAction,
	chooseNestedCommandAction,
	chooseFileAction,
	getMenuItem,
	importFiles,
	openNestedCommandMenu,
	waitForProjectActivation,
	registerAudioEditorHooks,
} from './audio-editor-test-helpers.js';
import { installDesktopScapeChecksumSave } from './helpers/desktop-scape-checksum-save.js';
import { installDesktopSpeedWarmupManifest } from './helpers/desktop-speed-warmup-fixture.js';

test.describe('direct Scape save publication', () => {
	registerAudioEditorHooks();

	test('streams a valid archive to File System Access without a renderer-sized Blob', async ({ page }) => {
		const errors = collectClientErrors(page);
		let downloads = 0;
		page.on('download', () => { downloads += 1; });
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		await page.evaluate(() => {
			globalThis.__scapeDirectSave = {
				aborts: 0,
				chunks: [],
				closes: 0,
				opens: 0,
				pickerOptions: null,
			};
			Object.defineProperty(globalThis, 'showSaveFilePicker', {
				configurable: true,
				value: async (options) => {
					globalThis.__scapeDirectSave.pickerOptions = options;
					return {
						name: 'direct.sscape',
						async createWritable() {
							globalThis.__scapeDirectSave.opens += 1;
							return {
								async write(chunk) {
									if (!(chunk instanceof Uint8Array)) throw new TypeError('Expected a byte chunk.');
									globalThis.__scapeDirectSave.chunks.push(chunk.slice());
								},
								async close() { globalThis.__scapeDirectSave.closes += 1; },
								async abort() { globalThis.__scapeDirectSave.aborts += 1; },
							};
						},
					};
				},
			});
		});

		await chooseExportProjectFileAction(page, editor);
		await expect.poll(() => page.evaluate(() => globalThis.__scapeDirectSave.closes)).toBe(1);
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
		const saved = await page.evaluate(() => ({
			aborts: globalThis.__scapeDirectSave.aborts,
			chunks: globalThis.__scapeDirectSave.chunks.map((chunk) => [...chunk]),
			closes: globalThis.__scapeDirectSave.closes,
			opens: globalThis.__scapeDirectSave.opens,
			pickerOptions: globalThis.__scapeDirectSave.pickerOptions,
		}));
		expect(saved.opens).toBe(1);
		expect(saved.closes).toBe(1);
		expect(saved.aborts).toBe(0);
		expect(downloads).toBe(0);
		expect(saved.chunks.length).toBeGreaterThan(0);
		expect(Math.max(...saved.chunks.map((chunk) => chunk.length))).toBeLessThanOrEqual(4 * 1024 * 1024);
		expect(saved.pickerOptions.types[0].accept['application/vnd.soundscaper.scape+zip']).toEqual(['.sscape']);

		const archive = Buffer.concat(saved.chunks.map((chunk) => Buffer.from(chunk)));
		const projectInput = editor.locator('[data-aup4-input]');
		const projectId = await editor.getAttribute('data-project-id');
		const fileMenu = editor.getByRole('menuitem', { name: 'File', exact: true });
		const collision = page.getByRole('dialog', { name: 'Project already exists', exact: true });
		await chooseFileAction(page, editor, 'New');
		await expect(editor).not.toHaveAttribute('data-project-id', projectId);
		await waitForProjectActivation(editor);
		await projectInput.setInputFiles({ name: 'direct.sscape', mimeType: 'application/vnd.soundscaper.scape+zip', buffer: archive });
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
		await expect(editor).toHaveAttribute('data-project-id', projectId);
		await expect(collision).toBeHidden();

		await chooseNestedCommandAction(page, editor, 'Tracks', ['Add new track', 'Audio track']);
		await expect(editor).toHaveAttribute('data-track-count', '2');
		await fileMenu.focus();
		await projectInput.setInputFiles({
			name: 'direct.sscape',
			mimeType: 'application/vnd.soundscaper.scape+zip',
			buffer: archive,
		});
		await expect(collision).toBeVisible();
		await expect(collision).toHaveAccessibleDescription(/has the same ID\.$/u);
		await expect(collision.getByRole('button', { name: 'Replace', exact: true })).toHaveCount(0);
		const openAsCopy = collision.getByRole('button', { name: 'Open as copy', exact: true });
		await expect(openAsCopy).toBeFocused();
		const resize = collision.getByRole('button', { name: 'Resize: Project already exists', exact: true });
		await resize.focus();
		await page.keyboard.press('Tab');
		await expect(collision.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
		await page.keyboard.press('Escape');
		await expect(collision).toBeHidden();
		await expect(fileMenu).toBeFocused();

		await projectInput.setInputFiles({
			name: 'direct.sscape',
			mimeType: 'application/vnd.soundscaper.scape+zip',
			buffer: archive,
		});
		await expect(collision).toBeVisible();
		await expect(openAsCopy).toBeFocused();
		await openAsCopy.click();
		await expect(editor.locator('[data-project-name]')).toContainText('copy');
		expect(errors).toEqual([]);
	});

	test('downloads a Scape project when the browser blocks the native save picker', async ({ page }) => {
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		await page.evaluate(() => Object.defineProperty(globalThis, 'showSaveFilePicker', {
			configurable: true,
			value: async () => { throw new DOMException('Picker blocked', 'SecurityError'); },
		}));
		const [download] = await Promise.all([
			page.waitForEvent('download'),
			chooseExportProjectFileAction(page, editor),
		]);
		expect(download.suggestedFilename()).toMatch(/\.sscape$/u);
		expect((await readFile(await download.path())).subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 3, 4]));
	});

	test('acknowledges a desktop save that requires a new destination next time', async ({ page }) => {
		await page.addInitScript(() => {
			const state = { picks: 0, overwrites: 0, remembered: [], publications: [] };
			let bytes = [];
			globalThis.__scapeSaveReceipt = state;
			globalThis.soundscaperDesktop = { v1: {
				chooseSaveTarget: async () => {
					state.picks += 1;
					return { id: 'a'.repeat(48), name: 'published.sscape', originalFile: { id: 'b'.repeat(48), name: 'published.sscape' } };
				},
				prepareOriginalOverwrite: async () => { state.overwrites += 1; return null; },
				restoreProjectFile: async () => null,
				rememberProjectFile: async ({ originalId }) => { state.remembered.push(originalId); },
				releaseSaveTarget: async () => true,
				abortWrite: async () => true,
				beginWrite: async () => { bytes = []; return { writeId: 'c'.repeat(48), chunkSize: 1024 * 1024 }; },
				writeChunk: async ({ bytes: chunk }) => {
					for (const byte of chunk) bytes.push(byte);
					return { nextOffset: bytes.length };
				},
				finishWrite: async () => {
					state.publications.push(bytes.slice(0, 4));
					return { byteLength: bytes.length, originalFile: null };
				},
			} };
		});
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		for (const expected of [1, 2]) {
			await chooseNestedCommandAction(page, editor, 'Tracks', ['Add new track', 'Audio track']);
			await chooseFileAction(page, editor, 'Save project');
			await expect.poll(() => page.evaluate(() => globalThis.__scapeSaveReceipt.publications.length)).toBe(expected);
			await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
		}
		expect(await page.evaluate(() => globalThis.__scapeSaveReceipt)).toEqual({
			picks: 2,
			overwrites: 0,
			remembered: [null, null],
			publications: [[0x50, 0x4b, 3, 4], [0x50, 0x4b, 3, 4]],
		});
	});

	test('exports archive checksums for the exact file streamed through Desktop Save As', async ({ page }) => {
		const directory = await mkdtemp(join(tmpdir(), 'soundscaper-browser-desktop-checksums-'));
		await installDesktopSpeedWarmupManifest(page);
		const fixture = await installDesktopScapeChecksumSave(page, directory);
		const errors = collectClientErrors(page);
		try {
			const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
			await importFiles(editor, [createWavFixture({ name: 'Interview.wav', frequency: 330, duration: .1, channelCount: 1 })]);
			await page.evaluate(() => { globalThis.__desktopChecksumBlobs.observe = true; });
			await chooseExportProjectFileAction(page, editor);
			await expect.poll(() => fixture.receipts.length).toBe(1);
			await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
			const archive = await readFile(fixture.archivePath);
			const menu = await openNestedCommandMenu(page, editor, 'File', ['Project management']);
			await expect(getMenuItem(menu, 'Save archive checksums')).toBeEnabled();
			const qualification = await page.evaluate(() => globalThis.__desktopChecksumBlobs.sizes);
			expect(qualification.every(bytes => bytes < archive.byteLength)).toBe(true);
			expect(fixture.ranges.length).toBeGreaterThan(0);
			expect(fixture.ranges.every(value => /^bytes=\d+-\d+$/u.test(value))).toBe(true);
			expect(fixture.released).toEqual([fixture.receipts[0].scapeReadback.id]);
			await page.keyboard.press('Escape');
			await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Save archive checksums']);
			await expect(editor.locator('[data-status]')).toContainText('Archive checksums saved');
			expect(fixture.purposes).toEqual(['project', 'report']);
			const report = JSON.parse(await readFile(fixture.reportPath, 'utf8'));
			const reader = new ZipReader(new Uint8ArrayReader(archive), { useWebWorkers: false });
			try {
				const expected = [];
				for (const entry of (await reader.getEntries()).filter(candidate => !candidate.directory)) {
					const bytes = await entry.getData(new Uint8ArrayWriter());
					expected.push({ path: entry.filename, byteLength: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') });
				}
				expect(expected.map(({ path }) => path)).toEqual(expect.arrayContaining(['manifest.json', 'project.json']));
				expect(expected.some(({ path }) => path.endsWith('.f32c'))).toBe(true);
				expect(report.members.map(({ path, byteLength, sha256 }) => ({ path, byteLength, sha256 }))).toEqual(expected.sort((a, b) => a.path.localeCompare(b.path)));
			} finally { await reader.close(); }
			await expect(editor.locator('[data-editor-toast="workspace-status-error"]')).toHaveCount(0);
			expect(errors).toEqual([]);
		} finally {
			await fixture.dispose();
			await rm(directory, { recursive: true, force: true });
		}
	});

	test('retains the bounded browser-download fallback when File System Access is unavailable', async ({ page }) => {
		const errors = collectClientErrors(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		await page.evaluate(() => Object.defineProperty(globalThis, 'showSaveFilePicker', {
			configurable: true,
			value: undefined,
		}));
		const downloading = page.waitForEvent('download');
		await chooseExportProjectFileAction(page, editor);
		const download = await downloading;
		expect(download.suggestedFilename()).toMatch(/\.sscape$/u);
		const path = await download.path();
		expect(path).toBeTruthy();
		const archive = await readFile(path);
		expect(archive.byteLength).toBeGreaterThan(0);
		const projectId = await editor.getAttribute('data-project-id');
		await chooseFileAction(page, editor, 'New');
		await expect(editor).not.toHaveAttribute('data-project-id', projectId);
		await waitForProjectActivation(editor);
		await editor.locator('[data-aup4-input]').setInputFiles({
			name: 'fallback.sscape',
			mimeType: 'application/vnd.soundscaper.scape+zip',
			buffer: archive,
		});
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
		await expect(editor).toHaveAttribute('data-project-id', projectId);
		await expect(page.getByRole('dialog', { name: 'Project already exists', exact: true })).toBeHidden();
		expect(errors).toEqual([]);
	});
});
