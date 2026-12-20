/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test, toneA } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, chooseFileAction, chooseNestedCommandAction, clickClipInterior,
	clipByName, importFiles, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';
import { createLabeledJoinBoundaryProject } from '../helpers/labeled-join-boundary-project.ts';
import { exportScapeProject } from '../../src/common/editor/scape-project.js';
import { createSoundscaperProjectStore } from '../../src/soundscaper/editor-project-store.ts';

test('Join labeled audio joins intersecting clip runs once across separate labels', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await chooseCommandAction(page, editor, 'Edit', 'Preferences');
	const preferences = page.getByRole('dialog', { name: 'Editor preferences', exact: true });
	await preferences.getByRole('tab', { name: /Editing$/u }).click();
	await preferences.getByRole('checkbox', { name: 'Apply 2 ms fades to new clips', exact: true }).uncheck();
	await preferences.getByRole('button', { name: 'Close', exact: true }).last().click();
	await importFiles(editor, [toneA]);
	const original = clipByName(editor, toneA.name);
	const box = await original.locator('.clip-display').boundingBox();
	expect(box).not.toBeNull();
	const splitTool = editor.getByRole('button', { name: 'Split tool', exact: true });
	await splitTool.click();
	await clickClipInterior(page, original, 0.25);
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	await clickClipInterior(page, clipByName(editor, toneA.name).last(), 2 / 3);
	await expect(editor).toHaveAttribute('data-clip-count', '3');
	await splitTool.click();
	for (const [start, end] of [[0.125, 0.375], [0.625, 0.875]]) {
		const ruler = await editor.locator('[data-ruler]').boundingBox();
		await page.mouse.move(box.x + box.width * start, ruler.y + 26);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width * end, ruler.y + 26, { steps: 4 });
		await page.mouse.up();
		await page.keyboard.press('Control+b');
		await editor.getByRole('textbox', { name: /^Edit labels:/u }).press('Enter');
	}
	await expect(editor.locator('[data-label-track] .audio-editor-label-marker')).toHaveCount(2);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseNestedCommandAction(page, editor, 'Edit', ['Labeled audio', 'Join']);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
});

test('Join labeled audio preserves the neighboring files outside the label', async ({ page }) => {
	const project = createLabeledJoinBoundaryProject();
	const store = createSoundscaperProjectStore({ indexedDB: null, preferOpfs: false });
	let archive;
	try {
		for (const [index, source] of project.sources.entries()) {
			if (source.kind !== 'audio') throw new TypeError('Expected audio fixture sources.');
			const writer = await store.beginSourceWrite(source.storageKey, source);
			await writer.write([new Float32Array(source.frameCount).fill((index + 1) / 8)]);
			await writer.commit();
		}
		archive = (await exportScapeProject(project, store)).blob;
	} finally { await store.close(); }
	const editor = await bootEditor(page, '/embed/en/');
	const picking = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await picking).setFiles({ name: 'Labeled join.sscape', mimeType: 'application/zip', buffer: Buffer.from(await archive.arrayBuffer()) });
	await expect(editor).toHaveAttribute('data-project-id', project.id);
	await waitForProjectActivation(editor);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseNestedCommandAction(page, editor, 'Edit', ['Labeled audio', 'Join']);
	await expect(editor).toHaveAttribute('data-clip-count', '3');
	await expect.poll(async () => (await persistedProject(page, project.id))?.clips
		.map(clip => [clip.id, clip.sourceId, clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames])).toEqual([
		['outside-left', 'earlier', 0, 0, 4800], ['first', 'programme', 4800, 4800, 9600], ['outside-right', 'later', 14_400, 0, 4800],
	]);
	await chooseCommandAction(page, editor, 'Edit', 'Undo');
	await expect(editor).toHaveAttribute('data-clip-count', '4');
});
