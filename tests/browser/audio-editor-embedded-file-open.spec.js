/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test, toneA } from './audio-editor-test-fixtures.js';
import { getMenuItem, resolveBrowserProductTestUrl, seedWorkspaceOnboardingComplete } from './audio-editor-test-helpers.js';

test('File Open imports audio from the allowed cross-origin editor embed', async ({ page }) => {
	await seedWorkspaceOnboardingComplete(page);
	const editorUrl = resolveBrowserProductTestUrl('/embed/en/');
	const hostUrl = new URL('/playwright-editor-host/', editorUrl);
	hostUrl.hostname = 'localhost';
	await page.route(editorUrl, async route => {
		const response = await route.fetch();
		const headers = response.headers();
		expect(headers['content-security-policy']).toContain("frame-ancestors 'self' https://mindscaper.org");
		headers['content-security-policy'] = headers['content-security-policy']
			.replace("frame-ancestors 'self' https://mindscaper.org", `frame-ancestors 'self' ${hostUrl.origin}`);
		await route.fulfill({ response, headers });
	});
	await page.route(hostUrl.href, route => route.fulfill({
		contentType: 'text/html',
		body: `<iframe title="Embedded editor" src="${editorUrl}" style="width: 100%; height: 95vh; border: 0"></iframe>`,
	}));
	await page.goto(hostUrl.href, { waitUntil: 'domcontentloaded' });
	const editor = page.frameLocator('iframe[title="Embedded editor"]');
	await expect(editor.locator('[data-audio-editor]')).toHaveAttribute('data-editor-ready', 'true', { timeout: 20_000 });
	const file = editor.getByRole('menubar', { name: 'Application menu' }).getByRole('menuitem', { name: 'File', exact: true });
	await file.click();
	const open = getMenuItem(editor.getByRole('menu', { name: 'File', exact: true }), 'Open');
	const [chooser] = await Promise.all([
		page.waitForEvent('filechooser', { timeout: 5_000 }),
		open.click(),
	]);
	await chooser.setFiles(toneA);
	await expect(editor.getByRole('tab', { name: 'browser-tone-a', exact: true })).toHaveAttribute('aria-selected', 'true');
	await expect(editor.locator('[data-audio-editor]')).toHaveAttribute('data-clip-count', '1');
});
