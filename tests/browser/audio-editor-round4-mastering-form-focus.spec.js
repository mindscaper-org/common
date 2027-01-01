/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test, longTone } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, importFiles } from './audio-editor-test-helpers.js';

test('committing a mastering sequence name keeps its field available for continued keyboard editing', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await importFiles(editor, [longTone]);
	await chooseCommandAction(page, editor, 'Tools', 'Mastering sequences');
	const mastering = page.getByRole('dialog', { name: 'Mastering sequences', exact: true });
	await mastering.getByRole('button', { name: 'New sequence', exact: true }).click();
	const name = mastering.getByRole('form', { name: 'Sequence name', exact: true }).getByRole('textbox');
	await name.fill('Album order');
	await name.press('Enter');
	await expect(name).toHaveValue('Album order');
	await expect(name).toBeFocused();
	await page.keyboard.type(' encore');
	await expect(name).toHaveValue('Album order encore');
	await page.keyboard.press('Enter');
	await expect(mastering.getByRole('combobox', { name: 'Sequence', exact: true })
		.locator('option:checked')).toHaveText('Album order encore');
	await expect(name).toBeFocused();
});

test('applying a mastering entry title returns focus to the same entry field', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await importFiles(editor, [longTone]);
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseCommandAction(page, editor, 'Window', 'Markers');
	await editor.getByRole('region', { name: 'Markers', exact: true })
		.getByRole('button', { name: '+ New Marker', exact: true }).click();
	await chooseCommandAction(page, editor, 'Tools', 'Mastering sequences');
	const mastering = page.getByRole('dialog', { name: 'Mastering sequences', exact: true });
	await mastering.getByRole('button', { name: 'New sequence', exact: true }).click();
	await mastering.getByRole('button', { name: 'Add region', exact: true }).click();
	const title = mastering.locator('[data-mastering-entry]').getByRole('textbox', { name: 'Title', exact: true });
	await title.fill('First movement');
	await title.press('Enter');
	await expect(mastering.getByRole('form', { name: 'First movement', exact: true })).toBeVisible();
	await expect(title).toBeFocused();
	await page.keyboard.type(' reprise');
	await page.keyboard.press('Enter');
	await expect(mastering.getByRole('form', { name: 'First movement reprise', exact: true })).toBeVisible();
});
