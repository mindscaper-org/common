/* SPDX-License-Identifier: AGPL-3.0-only */
import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor } from './audio-editor-test-helpers.js';
import { legacyAupBatchMember } from '../helpers/legacy-aup-batch-files.ts';
import { legacyAupFiles } from '../helpers/more200-legacy-aup-file.ts';

test('dropping complete legacy projects with distinct blocks opens both projects in separate tabs', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	const before = await editor.getAttribute('data-project-id');
	const lane = editor.locator('.audio-editor-track-lane[data-track-lane]').first();
	const bounds = await lane.boundingBox();
	expect(bounds).not.toBeNull();
	const position = { clientX: bounds.x + Math.min(220, bounds.width - 24), clientY: bounds.y + bounds.height / 2 };
	const first = legacyAupBatchMember('Alpha', 'e0001.au', [.125, -.25, .375, -.5]);
	const second = legacyAupBatchMember('Beta', 'e0002.au', [.5, -.375, .25, -.125]);
	const payload = await selectedFilePayload([second.block, first.project, second.project, first.block]);
	const transfer = await page.evaluateHandle(inputs => {
		const data = new DataTransfer();
		for (const input of inputs) data.items.add(new File([new Uint8Array(input.bytes)], input.name, { type: input.type }));
		return data;
	}, payload);
	try {
		await lane.dispatchEvent('dragover', { dataTransfer: transfer, ...position });
		await lane.dispatchEvent('drop', { dataTransfer: transfer, ...position });
		const tabs = editor.getByRole('navigation', { name: 'Project tabs' });
		const alpha = tabs.getByRole('tab', { name: 'Alpha', exact: true });
		const beta = tabs.getByRole('tab', { name: 'Beta', exact: true });
		await expect(tabs.getByRole('tab')).toHaveCount(3);
		await expect(beta).toHaveAttribute('aria-selected', 'true');
		await expect(editor).toHaveAttribute('data-clip-count', '1');
		const betaId = await editor.getAttribute('data-project-id');
		expect(betaId).not.toBe(before);
		await alpha.click();
		await expect(alpha).toHaveAttribute('aria-selected', 'true');
		await expect(editor).toHaveAttribute('data-clip-count', '1');
		await expect(editor).not.toHaveAttribute('data-project-id', betaId);
		await expect(editor).not.toHaveAttribute('data-project-id', before);
		await tabs.getByRole('tab', { name: 'Untitled project', exact: true }).click();
		await expect(editor).toHaveAttribute('data-project-id', before);
		await expect(editor).toHaveAttribute('data-clip-count', '0');
	} finally {
		await transfer.dispose();
	}
});

test('dropping two legacy projects reports the ambiguity and preserves the open document', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	const before = await editor.getAttribute('data-project-id');
	const lane = editor.locator('.audio-editor-track-lane[data-track-lane]').first();
	const bounds = await lane.boundingBox();
	expect(bounds).not.toBeNull();
	const position = { clientX: bounds.x + Math.min(220, bounds.width - 24), clientY: bounds.y + bounds.height / 2 };
	const { projectFile, dataFile } = legacyAupFiles('utf-8');
	const files = [projectFile, new File([await projectFile.arrayBuffer()], 'Another-project.aup', { type: projectFile.type }), dataFile];
	const payload = await selectedFilePayload(files);
	const transfer = await page.evaluateHandle(inputs => {
		const data = new DataTransfer();
		for (const input of inputs) data.items.add(new File([new Uint8Array(input.bytes)], input.name, { type: input.type }));
		return data;
	}, payload);
	await lane.dispatchEvent('dragover', { dataTransfer: transfer, ...position });
	await lane.dispatchEvent('drop', { dataTransfer: transfer, ...position });
	await expect(editor.getByRole('alert')).toContainText('one legacy Audacity project');
	await expect(editor).toHaveAttribute('data-project-id', before);
	await expect(editor).toHaveAttribute('data-clip-count', '0');
	await expect(editor.getByRole('navigation', { name: 'Project tabs' }).getByRole('tab')).toHaveCount(1);
	await transfer.dispose();
	const retry = await page.evaluateHandle(inputs => {
		const data = new DataTransfer();
		for (const input of [inputs[0], inputs[2]]) data.items.add(new File([new Uint8Array(input.bytes)], input.name, { type: input.type }));
		return data;
	}, payload);
	await lane.dispatchEvent('dragover', { dataTransfer: retry, ...position });
	await lane.dispatchEvent('drop', { dataTransfer: retry, ...position });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor).not.toHaveAttribute('data-project-id', before);
	await retry.dispose();
});

function selectedFilePayload(files) {
	return Promise.all(files.map(async file => ({ name: file.name, type: file.type, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) })));
}
