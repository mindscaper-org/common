/* SPDX-License-Identifier: AGPL-3.0-only */
import { mkdir, readFile } from 'node:fs/promises';
import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseExportProjectFileAction, chooseNestedCommandAction, getMenuItem, openNestedCommandMenu } from './audio-editor-test-helpers.js';
import { installDesktopScapeChecksumSave } from './helpers/desktop-scape-checksum-save.js';
import { createSoundscaperProject } from '../../src/soundscaper/editor-project.ts';
import { parseArchiveManifest } from '../../src/common/editor/archive-manifest.ts';
import { createScapeArchiveManifest } from '../../src/common/editor/scape-archive-manifest.ts';
import { exportScapeProject } from '../../src/common/editor/scape-project.js';
import { createProjectStore } from '../../src/common/editor/storage.js';
import { rewriteScapeProjectDocument } from '../helpers/scape-archive-rewrite.js';

test('native checksum export cancellation preserves its report for a successful retry', async ({ page }, testInfo) => {
	const store = createProjectStore({ indexedDB: null, preferOpfs: false });
	let future;
	try {
		const archive = await exportScapeProject(createSoundscaperProject({ id: 'manifest-owner', title: 'Future archive' }), store);
		future = await rewriteScapeProjectDocument(archive.blob, project => {
			project.schemaVersion = 2; project.opaqueValue = 'Retain';
		});
	} finally { await store.close(); }
	const directory = testInfo.outputPath('opaque-checksums');
	await mkdir(directory, { recursive: true });
	let cancelReport = true;
	const desktop = await installDesktopScapeChecksumSave(page, directory, { cancelReport: () => cancelReport });
	try { await verifyChecksums(page, future, desktop, () => { cancelReport = false; }); }
	finally { await desktop.dispose(); }
});

async function verifyChecksums(page, future, desktop, acceptReport) {
	const editor = await bootEditor(page, '/embed/en/');
	await editor.locator('[data-aup4-input]').setInputFiles({ name: 'future.sscape', mimeType: 'application/vnd.soundscaper.scape+zip', buffer: Buffer.from(await future.arrayBuffer()) });
	await expect(editor).toHaveAttribute('data-project-id', /^opaque-project-/u);
	await chooseExportProjectFileAction(page, editor);
	await expect(editor.locator('[data-status]')).toContainText('All changes saved');
	await expect.poll(() => desktop.released.length).toBe(1);
	const written = await readFile(desktop.archivePath);
	expect(written).toEqual(Buffer.from(await future.arrayBuffer()));
	await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Save archive checksums']);
	await expect.poll(() => desktop.purposes.filter(purpose => purpose === 'report').length).toBe(1);
	await expect(editor.locator('[data-status]')).not.toContainText('Archive checksums saved');
	await expect(readFile(desktop.reportPath)).rejects.toMatchObject({ code: 'ENOENT' });
	acceptReport();
	await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Save archive checksums']);
	await expect(editor.locator('[data-status]')).toContainText('Archive checksums saved');
	const observed = parseArchiveManifest(await readFile(desktop.reportPath, 'utf8'));
	const expected = await createScapeArchiveManifest(new Blob([written]), { signal: new AbortController().signal });
	expect(observed.members).toEqual(expected.members);

	const archiveTabId = await editor.getAttribute('data-project-id');
	await editor.getByRole('button', { name: 'New project', exact: true }).click();
	await expect.poll(() => editor.getAttribute('data-project-id')).not.toBe(archiveTabId);
	const menu = await openNestedCommandMenu(page, editor, 'File', ['Project management']);
	await expect(getMenuItem(menu, 'Save archive checksums')).toBeDisabled();
}
