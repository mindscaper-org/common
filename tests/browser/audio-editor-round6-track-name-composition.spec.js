/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction } from './audio-editor-test-helpers.js';

test('track and output bus renaming keep the native composing Enter in their text fields', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	const track = editor.locator('[data-track-row]').first();
	await test.step('Rename the audio track', async () => {
		await exerciseComposingRename(page, editor, track, track.locator('[data-track-name] input'), '東京の録音');
	});
	await editor.getByRole('button', { name: 'Add track', exact: true }).click();
	await page.locator('.add-track-flyout').getByRole('menuitem', { name: 'Send track', exact: true }).click();
	const output = editor.locator('[data-output-track-row][data-output-scope="send"]').first();
	await test.step('Rename the send track', async () => {
		await exerciseComposingRename(page, editor, output, output.getByRole('textbox'), '東京の送信');
	});
});

async function exerciseComposingRename(page, editor, row, input, updatedName) {
	const name = row.locator('.track-control-panel__track-name-text');
	const original = await name.innerText();
	await name.dblclick();
	await expect(input).toBeFocused();
	await input.fill('とう');
	const prevented = await input.evaluate(field => {
		const event = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing: true });
		field.dispatchEvent(event);
		return event.defaultPrevented;
	});
	expect(prevented).toBe(false);
	await expect(input).toBeFocused();
	await expect(name).toHaveText(original);
	await input.fill(updatedName);
	await input.press('Enter');
	await expect(input).toHaveCount(0);
	await expect(name).toHaveText(updatedName);
	await chooseCommandAction(page, editor, 'Edit', 'Undo');
	await expect(name).toHaveText(original);
	await chooseCommandAction(page, editor, 'Edit', 'Redo');
	await expect(name).toHaveText(updatedName);
}
