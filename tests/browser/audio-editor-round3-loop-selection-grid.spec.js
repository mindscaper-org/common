/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test, toneA } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, chooseNestedCommandAction, clipByName, importFiles,
	showToolbarButton } from './audio-editor-test-helpers.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';

test('an inactive loop can select its exact boundaries and be cleared', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [toneA]);
	const clip = await clipByName(editor, toneA.name).locator('.clip-display').boundingBox();
	const ruler = await editor.locator('[data-ruler]').boundingBox();
	await page.mouse.move(clip.x + clip.width / 4, ruler.y + 26);
	await page.mouse.down();
	await page.mouse.move(clip.x + clip.width / 2, ruler.y + 26, { steps: 4 });
	await page.mouse.up();
	await chooseNestedCommandAction(page, editor, 'Select', ['Loop region', 'Set loop to selection']);
	const loopButton = editor.getByRole('button', { name: 'Loop selection', exact: true });
	await expect(loopButton).toHaveAttribute('aria-pressed', 'true');
	await loopButton.click();
	await expect(loopButton).toHaveAttribute('aria-pressed', 'false');
	await chooseCommandAction(page, editor, 'Select', 'Select none');
	await showToolbarButton(page, editor, 'Snap');
	await editor.getByRole('checkbox', { name: 'Snap', exact: true }).click();
	await chooseNestedCommandAction(page, editor, 'Select', ['Loop region', 'Set selection to loop']);
	await expect(editor.getByRole('group', { name: 'Selection start', exact: true }).locator('.timecode__display')).toHaveText('00h00m00.200s');
	await expect(editor.getByRole('group', { name: 'Selection end', exact: true }).locator('.timecode__display')).toHaveText('00h00m00.400s');
	await chooseNestedCommandAction(page, editor, 'Select', ['Loop region', 'Clear loop region']);
	const projectId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => (await persistedProject(page, projectId)).loop)
		.toEqual({ enabled: false, startFrame: 0, endFrame: 0 });
});
