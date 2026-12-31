/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, chooseNestedCommandAction, registerAudioEditorHooks } from './audio-editor-test-helpers.js';

registerAudioEditorHooks();

test('Reverb options retain keyboard control through menu dismissal and the nested About dialog', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await chooseCommandAction(page, editor, 'Generate', 'Tone');
	const tone = page.getByRole('dialog', { name: 'Tone', exact: true });
	await tone.getByRole('button', { name: 'Generate', exact: true }).click();
	await expect(tone).toBeHidden();
	await chooseCommandAction(page, editor, 'Select', 'Select all');
	await chooseNestedCommandAction(page, editor, 'Effect', ['Delay and reverb', 'Reverb']);
	const reverb = page.getByRole('dialog', { name: 'Apply effect', exact: true });
	const more = reverb.getByRole('button', { name: 'More options', exact: true });
	await more.focus();
	await more.press('Enter');
	const menu = page.getByRole('menu');
	await expect(menu).toBeVisible();
	await page.keyboard.press('Shift+Tab');
	await expect(menu).toBeHidden();
	await expect(reverb.getByRole('button', { name: 'Save preset', exact: true })).toBeFocused();

	await more.click();
	await expect(menu).toBeVisible();
	const bounds = await more.boundingBox();
	expect(bounds).not.toBeNull();
	await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
	await page.mouse.down();
	await expect(menu).toBeHidden();
	await page.mouse.move(bounds.x - 40, bounds.y + bounds.height / 2);
	await page.mouse.up();
	await more.press('Enter');
	await expect(menu).toBeVisible();

	await page.keyboard.press('Escape');
	await expect(menu).toBeHidden();

	await more.click();
	await page.getByRole('menuitem', { name: 'About', exact: true }).click();
	const about = page.getByRole('dialog', { name: /About.*Reverb/u });
	const close = about.getByRole('button', { name: 'Close', exact: true });
	await close.focus();
	await close.press('Tab');
	await expect(about.getByRole('button', { name: /Resize:/u })).toBeFocused();
	await page.keyboard.press('Tab');
	await expect(close).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(about).toBeHidden();
	await expect(reverb).toBeVisible();
});
