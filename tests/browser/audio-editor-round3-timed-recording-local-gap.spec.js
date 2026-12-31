/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor } from './audio-editor-test-helpers.js';

test.use({ timezoneId: 'Europe/Berlin' });

test('timed recording refuses local start and end times skipped by daylight saving', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await editor.getByRole('button', { name: 'Record options', exact: true }).click();
	await page.getByRole('dialog', { name: 'Record options', exact: true })
		.getByRole('button', { name: 'Timed recording', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'Set up timed recording', exact: true });
	const dates = dialog.locator('input[type="datetime-local"]');
	const start = dates.first();
	const schedule = dialog.getByRole('button', { name: 'Schedule recording', exact: true });
	const alert = dialog.getByRole('alert');
	await start.fill('2030-03-31T01:30');
	await expect(schedule).toBeEnabled();
	await start.fill('2030-03-31T02:30');
	await expect(start).toHaveValue('2030-03-31T02:30');
	await expect(schedule).toBeDisabled();
	await expect(start).toHaveAttribute('aria-invalid', 'true');
	await expect(alert).toHaveText('Enter a date and time that exist in your time zone.');
	await start.fill('2030-03-31T03:30');
	await expect(schedule).toBeEnabled();
	await expect(alert).toHaveCount(0);

	await start.fill('2030-03-31T01:30');
	await dialog.getByRole('radio', { name: 'End date and time', exact: true }).check();
	const end = dates.nth(1);
	await end.fill('2030-03-31T02:30');
	await expect(end).toHaveValue('2030-03-31T02:30');
	await expect(schedule).toBeDisabled();
	await expect(end).toHaveAttribute('aria-invalid', 'true');
	await expect(alert).toHaveText('Enter a date and time that exist in your time zone.');
	await end.fill('2030-03-31T03:30');
	await expect(schedule).toBeEnabled();
	await expect(alert).toHaveCount(0);
});
