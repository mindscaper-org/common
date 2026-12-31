/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction } from './audio-editor-test-helpers.js';

test('program names keep the keyboard position through cancellation, composition and confirmation', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await chooseCommandAction(page, editor, 'Tools', 'Macro manager');
	const manager = page.getByRole('dialog', { name: 'Macro manager', exact: true });
	await manager.getByRole('button', { name: 'New program', exact: true }).click();
	const name = manager.getByRole('textbox', { name: 'Program name', exact: true });
	const library = manager.locator('.audio-editor-macros-palette__library');
	const original = await name.inputValue();
	await name.fill('Cancelled draft');
	await name.press('Escape');
	await expect(manager).toBeVisible();
	await expect(name).toHaveValue(original);
	await manager.getByRole('textbox', { name: 'Program', exact: true }).click();
	await expect(library).not.toContainText('Cancelled draft');

	await name.fill('とう');
	await expect(library).not.toContainText('とう');
	const prevented = await name.evaluate(input => {
		const event = new KeyboardEvent('keydown', {
			key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing: true,
		});
		input.dispatchEvent(event);
		return event.defaultPrevented;
	});
	await expect(library).not.toContainText('とう');
	expect(prevented).toBe(false);
	await expect(name).toBeFocused();
	await name.fill('東京の作業');
	await name.press('Enter');
	await expect(library).toContainText('東京の作業');
	await expect(name).toBeFocused();
	await name.press('Tab');
	await expect(manager.getByRole('textbox', { name: 'Program', exact: true })).toBeFocused();

	await name.fill('Keyboard program');
	await name.press('Enter');
	await expect(library).toContainText('Keyboard program');
	await expect(name).toBeFocused();
	await name.press('End');
	await name.pressSequentially(' encore');
	await name.press('Enter');
	await expect(library).toContainText('Keyboard program encore');
	await expect(name).toBeFocused();
	await name.press('Tab');
	await expect(manager.getByRole('textbox', { name: 'Program', exact: true })).toBeFocused();
});
