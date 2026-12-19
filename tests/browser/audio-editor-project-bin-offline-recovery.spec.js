/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, waitForEditor, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { installLinkedAudioBridge } from './helpers/linked-audio-relink-fixture.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';

for (const action of ['preview', 'place']) {
	test(`Project Bin can ${action} a linked WAV after the registry recovers`, async ({ page, context }) => {
		test.setTimeout(60_000);
		await installLinkedAudioBridge(page, undefined, { audioOnly: true });
		const editor = await bootEditor(page, '/embed/en/');
		await chooseCommandAction(page, editor, 'File', 'Link WAV');
		const item = editor.locator('[data-project-bin-item]');
		await expect(item).toHaveCount(1);
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
		const projectId = await editor.getAttribute('data-project-id');
		const before = await persistedProject(page, projectId);
		expect(before.clips).toHaveLength(0);
		const url = page.url();

		const offline = await context.newPage();
		await page.close();
		await installLinkedAudioBridge(offline, undefined, { audioOnly: true, registryUnavailable: true });
		await offline.goto(url);
		const active = await waitForEditor(offline);
		await expect(active).toHaveAttribute('data-project-id', projectId);
		await waitForProjectActivation(active);
		const card = active.locator('[data-project-bin-item]');
		await expect(card).toHaveAttribute('data-unavailable', 'true');
		await expect(active).toHaveAttribute('data-clip-count', '0');
		const button = card.getByRole('button', { name: action === 'preview' ? /^Play:/u : /^Add to timeline:/u });
		await button.click();
		await expect(offline.getByRole('alert').filter({ hasText: 'Local audio sources are missing' })).toBeVisible();
		await expect(active).toHaveAttribute('data-clip-count', '0');

		await offline.evaluate(() => { globalThis.__projectBinLinkedAudioFixture.registryUnavailable = false; });
		await button.click();
		await expect(card).toHaveAttribute('data-unavailable', 'false');
		if (action === 'preview') {
			await expect.poll(() => offline.evaluate(() => globalThis.__projectBinLinkedAudioFixture.rangeRequests.length)).toBeGreaterThan(0);
			await expect(active).toHaveAttribute('data-clip-count', '0');
		} else {
			await expect(active).toHaveAttribute('data-clip-count', '1');
			await expect(active.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
			const after = await persistedProject(offline, projectId);
			expect(after.clips[0].sourceId).toBe(before.sources[0].id);
			expect(after.sources).toEqual(before.sources);
		}
		await offline.close();
	});
}
