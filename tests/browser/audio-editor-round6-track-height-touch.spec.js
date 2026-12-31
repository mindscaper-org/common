/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test, toneA } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseNestedCommandAction, clipByName, importFiles } from './audio-editor-test-helpers.js';

test.use({ viewport: { width: 1100, height: 900 }, hasTouch: true });

test('native track height resize commits on release and cancels when a second touch starts a pinch', async ({ page, browserName }) => {
	test.skip(browserName !== 'chromium', 'Native touch uses the Chromium input protocol.');
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [toneA]);
	await chooseNestedCommandAction(page, editor, 'View', ['Zoom', 'Increase all track heights']);
	const clip = clipByName(editor, toneA.name);
	const row = clip.locator('xpath=ancestor::div[@data-track-row][1]');
	const header = row.locator('[data-track-header]');
	const rowHeight = async () => (await row.boundingBox()).height;
	const clipWidth = async () => (await clip.boundingBox()).width;
	const initial = await rowHeight();
	const box = await header.boundingBox();
	expect(box).not.toBeNull();
	const first = { x: box.x + 50, y: box.y + box.height - 2, id: 1 };
	const final = { ...first, y: first.y + 24 };
	await page.mouse.move(first.x, first.y);
	await page.mouse.down();
	await page.mouse.move(final.x, final.y, { steps: 4 });
	await page.mouse.up();
	await expect.poll(rowHeight).toBeGreaterThan(initial);
	const completed = await rowHeight();
	await editor.getByRole('button', { name: 'Undo', exact: true }).click();
	await expect.poll(rowHeight).toBe(initial);
	const cancellations = [];
	page.on('console', message => {
		if (message.text().startsWith('track-height-pointercancel')) cancellations.push(message.text());
	});
	await page.evaluate(() => document.addEventListener('pointercancel', event => {
		console.log('track-height-pointercancel', event.pointerType);
	}, true));
	const native = await page.context().newCDPSession(page);
	const touch = (type, ...touchPoints) => native.send('Input.dispatchTouchEvent', { type, touchPoints });
	const resizeWithTouch = async () => {
		await touch('touchStart', first);
		await touch('touchMove', { ...first, y: first.y + 10 });
		await touch('touchMove', final);
		await expect.poll(rowHeight).toBe(completed);
	};
	await resizeWithTouch();
	await touch('touchEnd');
	await expect.poll(rowHeight).toBe(completed);
	expect(cancellations).toEqual([]);
	await editor.getByRole('button', { name: 'Undo', exact: true }).click();
	await expect.poll(rowHeight).toBe(initial);

	const widthBeforePinch = await clipWidth();
	await resizeWithTouch();
	const second = { x: box.x + box.width + 250, y: first.y - 20, id: 2 };
	await touch('touchStart', final, second);
	await touch('touchMove', final, { ...second, x: second.x + 100 });
	await expect.poll(clipWidth).toBeGreaterThan(widthBeforePinch);
	await expect.poll(rowHeight).toBe(initial);
	await touch('touchEnd');
	await expect.poll(rowHeight).toBe(initial);

	await editor.getByRole('button', { name: 'Redo', exact: true }).click();
	await expect.poll(rowHeight).toBe(completed);
});
