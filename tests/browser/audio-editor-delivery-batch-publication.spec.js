/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, test, toneA } from './audio-editor-test-fixtures.js';
import {
	bootEditor,

	chooseFileAction,
	closeDialog,
	collectClientErrors,
	importFiles,
	openExportDialog,
	registerAudioEditorHooks,
} from './audio-editor-test-helpers.js';
import { chooseExportFormat } from './helpers/export-format-selection.js';
import { installDesktopSpeedWarmupManifest } from './helpers/desktop-speed-warmup-fixture.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';

test.describe('delivery batch publication', () => {
	registerAudioEditorHooks();

	test('reports only published files and retries the member whose first save failed', async ({ page }) => {
		test.setTimeout(120_000);
		const errors = collectClientErrors(page);
		const editor = await bootEditor(page, '/embed/en/');
		await importFiles(editor, [toneA]);

		const exportDialog = await openExportDialog(page, editor);
		await saveAudioPreset(page, exportDialog, 'WAV master');
		await chooseExportFormat(page, exportDialog, 'AIFF');
		await saveAudioPreset(page, exportDialog, 'AIFF master');
		await closeDialog(exportDialog);

		await installFailOnceSaveTarget(page);
		await chooseFileAction(page, editor, 'Delivery queue');
		const queue = page.getByRole('dialog', { name: 'Delivery queue', exact: true });
		await expect(queue).toBeVisible();
		const formats = queue.getByRole('group', { name: 'Formats', exact: true });
		await formats.getByRole('checkbox', { name: 'WAV master', exact: true }).check();
		await formats.getByRole('checkbox', { name: 'AIFF master', exact: true }).check();
		await queue.getByRole('button', { name: 'Queue batch', exact: true }).click();

		const wav = queue.getByRole('listitem').filter({ hasText: 'project — WAV master' });
		const aiff = queue.getByRole('listitem').filter({ hasText: 'project — AIFF master' });
		await expect(wav).toContainText('Delivered', { timeout: 30_000 });
		await expect(aiff).toContainText('Failed', { timeout: 30_000 });
		await expect(queue.getByText('1 delivered, 1 failed, 0 cancelled, 0 not started.', { exact: true }))
			.toBeVisible();
		const firstPass = await publishedFiles(page);
		expect(firstPass.committed).toHaveLength(1);
		expect(firstPass.committed[0].name).toMatch(/\.wav$/u);
		expect(firstPass.committed[0].signature).toBe('RIFF');
		expect(firstPass.committed[0].byteLength).toBeGreaterThan(1_000);
		expect(firstPass.failed).toEqual([{ name: expect.stringMatching(/\.aiff$/u), aborts: 1 }]);

		await queue.getByRole('button', { name: 'Retry what did not deliver', exact: true }).click();
		await expect(aiff).toContainText('Delivered', { timeout: 30_000 });
		await expect(queue.getByText('2 delivered, 0 failed, 0 cancelled, 0 not started.', { exact: true }))
			.toBeVisible();
		const final = await publishedFiles(page);
		expect(final.committed).toHaveLength(2);
		expect(final.committed.map(({ name }) => name)).toEqual([
			firstPass.committed[0].name,
			expect.stringMatching(/\.aiff$/u),
		]);
		expect(final.committed.map(({ signature }) => signature)).toEqual(['RIFF', 'FORM']);
		expect(final.committed.every(({ byteLength }) => byteLength > 1_000)).toBe(true);
		expect(final.failed).toEqual(firstPass.failed);
		expect(errors).toEqual([]);
	});
	test('Queue batch selects a destination and saves the desktop project before admission', async ({ page }) => {
		test.setTimeout(90_000);
		await installPersistentDeliverySaveBridge(page);
		const editor = await bootEditor(page, '/embed/en/');
		await importFiles(editor, [toneA]);
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
		const projectId = await editor.getAttribute('data-project-id');
		const project = await persistedProject(page, projectId);
		await page.evaluate(({ id, revision }) => {
			globalThis.__persistentDeliverySaveFixture.project = { id, revision };
		}, project);

		const exportDialog = await openExportDialog(page, editor);
		await saveAudioPreset(page, exportDialog, 'WAV master');
		await closeDialog(exportDialog);
		await chooseFileAction(page, editor, 'Delivery queue');
		const queue = page.getByRole('dialog', { name: 'Delivery queue', exact: true });
		const preset = queue.getByRole('checkbox', { name: 'WAV master', exact: true });
		await preset.check();
		const queueBatch = queue.getByRole('button', { name: 'Queue batch', exact: true });
		const state = () => page.evaluate(() => globalThis.__persistentDeliverySaveFixture);

		await queueBatch.click();
		await expect.poll(async () => (await state()).calls).toEqual(['destination']);
		await expect(queueBatch).toBeEnabled();
		await expect(preset).toBeChecked();
		await expect(queue.getByText('1 deliveries queued.', { exact: true })).toBeHidden();

		await queueBatch.click();
		await expect.poll(async () => (await state()).calls).toEqual(['destination', 'destination', 'save-picker']);
		await expect(queueBatch).toBeEnabled();
		await expect(preset).toBeChecked();
		await expect(queue.getByRole('listitem')).toHaveCount(0);

		await queueBatch.click();
		const job = queue.getByRole('listitem').filter({ hasText: 'project — WAV master' });
		await expect(job).toContainText('Queued');
		const { calls, savedBytes, savedName, admission, entries } = await state();
		expect(calls).toEqual(['destination', 'destination', 'save-picker', 'save-picker', 'saved', 'associated', 'enqueue']);
		expect(savedBytes).toBeGreaterThan(0);
		expect(savedName).toMatch(/\.sscape$/u);
		expect(admission.projectIdentity).toMatchObject({ projectId, projectRevision: project.revision });
		expect(entries[0].batchMember.settings.format).toBe('wav');
	});
});

async function saveAudioPreset(page, dialog, name) {
	await dialog.getByRole('button', { name: 'Save preset', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Save as new preset', exact: true }).click();
	const prompt = page.getByRole('dialog', { name: 'Save as new preset', exact: true });
	await prompt.getByRole('textbox', { name: 'Preset name', exact: true }).fill(name);
	await prompt.getByRole('button', { name: 'Save preset', exact: true }).click();
	await expect(prompt).toBeHidden();
	await expect(dialog.getByRole('button', { name: /^Preset(?::|$)/u })).toContainText(name);
}

async function installFailOnceSaveTarget(page) {
	await page.evaluate(() => {
		const state = { sessions: [], failAiff: true };
		globalThis.__deliveryBatchFiles = state;
		Object.defineProperty(globalThis, 'showSaveFilePicker', {
			configurable: true,
			value: async ({ suggestedName }) => ({
				name: suggestedName,
				async createWritable() {
					const session = { name: suggestedName, bytes: [], committed: false, aborts: 0 };
					state.sessions.push(session);
					return {
						async write(value) {
							if (state.failAiff && session.name.endsWith('.aiff')) {
								state.failAiff = false;
								throw new Error('One controlled AIFF destination write failure.');
							}
							if (value?.type === 'write') {
								const end = value.position + value.data.byteLength;
								while (session.bytes.length < end) session.bytes.push(0);
								value.data.forEach((byte, index) => { session.bytes[value.position + index] = byte; });
							} else {
								for (const byte of value) session.bytes.push(byte);
							}
						},
						async close() { session.committed = true; },
						async abort() { session.aborts += 1; },
					};
				},
			}),
		});
	});
}

async function publishedFiles(page) {
	return page.evaluate(() => {
		const sessions = globalThis.__deliveryBatchFiles.sessions;
		const summary = (session) => ({
			name: session.name,
			byteLength: session.bytes.length,
			signature: String.fromCharCode(...session.bytes.slice(0, 4)),
		});
		return {
			committed: sessions.filter((session) => session.committed).map(summary),
			failed: sessions.filter((session) => !session.committed).map(({ name, aborts }) => ({ name, aborts })),
		};
	});
}

async function installPersistentDeliverySaveBridge(page) {
	await installDesktopSpeedWarmupManifest(page);
	await page.addInitScript(() => {
		const state = {
			calls: [], project: null, association: null, savedBytes: 0, savedName: null,
			destinationRequests: 0, saveRequests: 0, entries: [], admission: null,
		};
		const originalFile = { id: 'a'.repeat(48), name: 'Queued master.sscape' };
		const grantId = 'c'.repeat(48);
		let bytes = 0;
		const noOp = async () => undefined;
		const persistentDelivery = {
			async selectDestination() {
				state.calls.push('destination');
				return ++state.destinationRequests === 1 ? null : { grantId };
			},
			reauthorizeDestination: async () => ({ grantId }),
			async currentProjectIdentity({ projectId }) {
				if (!projectId || state.association?.projectId !== projectId || !state.savedBytes) return null;
				return { projectId, projectRevision: state.project.revision, projectSha256: 'bd'.repeat(32) };
			},
			async enqueueBatch({ items, admission }) {
				if (!state.association || !state.savedBytes) throw new Error('Queue admitted a project before file publication.');
				state.calls.push('enqueue');
				state.admission = admission;
				state.entries = items.map(({ description, batch }, index) => ({
					jobId: String(index + 1).repeat(48), label: description.label, state: 'queued', attempt: 0,
					progress: null, lastFailureCode: null, projectIdentity: description.projectIdentity,
					planFingerprint: description.planFingerprint, destinationGrantId: description.destinationGrantId,
					batchId: batch.batchId, batchMember: batch.member, report: null, result: null,
				}));
				return state.entries;
			},
			list: async () => ({ entries: state.entries, paused: true, nextCursor: null }),
			events: async () => ({ events: [], nextSequence: 0, hasMore: false }),
			pause: noOp, resume: noOp, reorder: noOp, cancel: noOp, retry: noOp,
		};
		const bridge = {
			persistentDelivery,
			async chooseSaveTarget({ purpose }) {
				if (purpose !== 'project') throw new Error('Expected the project save picker.');
				state.calls.push('save-picker');
				return ++state.saveRequests === 1 ? null : { id: 'b'.repeat(48), name: originalFile.name, originalFile };
			},
			async beginWrite() {
				bytes = 0;
				return { writeId: 'd'.repeat(48), chunkSize: 64 * 1024 };
			},
			async writeChunk({ offset, bytes: chunk }) {
				if (bytes !== offset) throw new Error('Unexpected project write offset.');
				bytes += chunk.byteLength;
				return { nextOffset: bytes };
			},
			async finishWrite() {
				state.calls.push('saved');
				state.savedBytes = bytes;
				state.savedName = originalFile.name;
				return { byteLength: bytes };
			},
			async rememberProjectFile(association) {
				state.calls.push('associated');
				state.association = association;
			},
			abortWrite: noOp,
			releaseSaveTarget: noOp,
			releaseOriginalFile: noOp,
		};
		Object.defineProperty(globalThis, '__persistentDeliverySaveFixture', { value: state });
		Object.defineProperty(globalThis, 'soundscaperDesktop', { enumerable: true, value: Object.freeze({ v1: bridge }) });
	});
}
