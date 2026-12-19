/* SPDX-License-Identifier: AGPL-3.0-only */
import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, clipByName, disableNativeSavePicker, waitForEditor, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { exportSamples } from './helpers/round2-audio-export.js';

for (const completion of ['footer', 'message Enter']) test(`Morse generation completes once through ${completion}`, async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await chooseCommandAction(page, editor, 'Generate', 'Morse code');
	const dialog = page.getByRole('dialog', { name: 'Morse code', exact: true });
	const message = dialog.locator('[data-generator-field="text"] input');
	await message.fill('EE');
	await expect(dialog.locator('.kw-audio-editor-generator__morse-code')).toHaveText('. .');
	const generate = dialog.getByRole('button', { name: 'Generate', exact: true });
	await expect(generate).toBeEnabled();
	if (completion === 'footer') await generate.click();
	else await message.press('Enter');
	await expect(dialog).toBeHidden();
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(clipByName(editor, 'Morse code')).toBeVisible();
});

test('generated audio survives a failed waveform worker reply and reopens for export', async ({ page }) => {
	await page.addInitScript(() => {
		globalThis.__generatorWaveformFaults = 0;
		const post = Worker.prototype.postMessage;
		Worker.prototype.postMessage = function (...args) {
			const [message] = args;
			if (message?.operation !== 'finish' || !String(message.requestId).startsWith('generator-block-')) {
				return Reflect.apply(post, this, args);
			}
			globalThis.__generatorWaveformFaults += 1;
			queueMicrotask(() => this.dispatchEvent(new MessageEvent('messageerror')));
		};
	});
	await disableNativeSavePicker(page);
	let editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await chooseCommandAction(page, editor, 'Generate', 'Morse code');
	const dialog = page.getByRole('dialog', { name: 'Morse code', exact: true });
	await dialog.locator('[data-generator-field="text"] input').fill('EE');
	await dialog.getByRole('button', { name: 'Generate', exact: true }).click();
	await expect(dialog).toBeHidden();
	await expect(clipByName(editor, 'Morse code')).toBeVisible();
	expect(await page.evaluate(() => globalThis.__generatorWaveformFaults)).toBe(1);
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	const projectId = await editor.getAttribute('data-project-id');
	expect(projectId).toBeTruthy();

	await page.reload();
	editor = await waitForEditor(page);
	await expect(editor).toHaveAttribute('data-project-id', projectId);
	await waitForProjectActivation(editor);
	await expect(clipByName(editor, 'Morse code')).toBeVisible();
	const samples = await exportSamples(page, editor);
	expect(samples).toHaveLength(14_400);
	expect(Math.max(...samples.map(Math.abs))).toBeGreaterThan(0.1);
});
