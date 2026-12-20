/* SPDX-License-Identifier: AGPL-3.0-only */

import { strFromU8, unzipSync } from 'fflate';
import { createWavFixture, expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseExportProjectFileAction, chooseFileAction, chooseNestedCommandAction, commitInput, importFiles } from './audio-editor-test-helpers.js';
import { originPrivateFileSystemAvailable } from './helpers/storage-capabilities.js';

const originalName = 'removed-destination.sscape';
const replacementName = 'replacement-destination.sscape';

test('File Save offers a replacement after its browser file is removed and saves only when chosen', async ({ page }) => {
	const { editor, original } = await saveAndRemoveOriginalProject(page, true);
	const replacement = page.getByRole('dialog', { name: 'Project file unavailable', exact: true });
	await chooseFileAction(page, editor, 'Save project');
	await expect(replacement).toBeVisible();
	expect(await page.evaluate(() => Reflect.get(window, 'saveReplacementPickerCount'))).toBe(1);
	await replacement.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(replacement).toBeHidden();
	expect(await page.evaluate(() => Reflect.get(window, 'saveReplacementPickerCount'))).toBe(1);

	await chooseFileAction(page, editor, 'Save project');
	await replacement.getByRole('button', { name: 'Save project as', exact: true }).click();
	await expect(replacement).toBeHidden();
	expect(await page.evaluate(() => Reflect.get(window, 'saveReplacementPickerCount'))).toBe(2);
	expect(await archiveSize(page, replacementName)).toBeNull();

	await chooseFileAction(page, editor, 'Save project');
	await replacement.getByRole('button', { name: 'Save project as', exact: true }).click();
	await expect(replacement).toBeHidden();
	expect(await page.evaluate(() => Reflect.get(window, 'saveReplacementPickerCount'))).toBe(3);
	assertSavedAudio(original, await readArchive(page, replacementName));
});

test('File Save reuses its selected browser handle when it can recreate the file', async ({ browserName, page }) => {
	test.skip(browserName !== 'chromium', 'Chromium can recreate this OPFS file through its retained handle.');
	const { editor, original } = await saveAndRemoveOriginalProject(page, false);
	await chooseFileAction(page, editor, 'Save project');
	assertSavedAudio(original, await readArchive(page, originalName));
	expect(await page.evaluate(() => Reflect.get(window, 'saveReplacementPickerCount'))).toBe(1);
	await expect(page.getByRole('dialog', { name: 'Project file unavailable', exact: true })).toBeHidden();
});

async function saveAndRemoveOriginalProject(page, requireExistingOriginal) {
	await page.addInitScript(({ originalName, replacementName, requireExistingOriginal }) => {
		let chosen = 0;
		const prototype = globalThis.FileSystemFileHandle?.prototype;
		const createWritable = prototype?.createWritable;
		if (requireExistingOriginal && typeof createWritable === 'function') {
			// Exercise native handles that require the selected entry to still exist.
			Object.defineProperty(prototype, 'createWritable', { configurable: true, value: async function (...args) {
				if (this.name === originalName) await this.getFile();
				return createWritable.apply(this, args);
			} });
		}
		Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: async () => {
			chosen += 1;
			if (chosen === 2) throw new DOMException('Picker dismissed.', 'AbortError');
			const root = await navigator.storage.getDirectory();
			return root.getFileHandle(chosen === 1 ? originalName : replacementName, { create: true });
		} });
		Object.defineProperty(window, 'saveReplacementPickerCount', { get: () => chosen });
	}, { originalName, replacementName, requireExistingOriginal });
	const editor = await bootEditor(page, '/embed/en/');
	test.skip(!await originPrivateFileSystemAvailable(page)
		|| !await page.evaluate(() => typeof globalThis.FileSystemFileHandle?.prototype.createWritable === 'function'),
	'This browser does not provide native origin-storage writable streams.');
	await importFiles(editor, [createWavFixture({ name: 'Voice.wav', frequency: 330, duration: .1, channelCount: 1 })]);
	await chooseExportProjectFileAction(page, editor);
	await expect(editor.locator('[data-status]')).toHaveText('All changes saved');
	const original = await readArchive(page, originalName);
	await page.evaluate(async name => (await navigator.storage.getDirectory()).removeEntry(name), originalName);
	await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Rename project']);
	const rename = page.getByRole('dialog', { name: 'Rename project', exact: true });
	await commitInput(rename.getByRole('textbox', { name: 'Project name', exact: true }), 'Interview edits');
	await rename.getByRole('button', { name: 'Save name', exact: true }).click();
	await expect(rename).toBeHidden();
	return { editor, original };
}

function assertSavedAudio(original, written) {
	expect(JSON.parse(strFromU8(written['project.json'])).title).toBe('Interview edits');
	const mediaPath = Object.keys(original).find(path => path.endsWith('.f32c'));
	if (!mediaPath) throw new Error('The saved project archive has no PCM member.');
	expect(written[mediaPath]).toEqual(original[mediaPath]);
}

function archiveSize(page, name) {
	return page.evaluate(async name => {
		try {
			const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
			return (await handle.getFile()).size;
		} catch (error) {
			if (error instanceof DOMException && error.name === 'NotFoundError') return null;
			throw error;
		}
	}, name);
}

async function readArchive(page, name) {
	await expect.poll(async () => await archiveSize(page, name) ?? 0).toBeGreaterThan(0);
	const bytes = await page.evaluate(async name => {
		const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
		return Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
	}, name);
	return unzipSync(Uint8Array.from(bytes));
}
