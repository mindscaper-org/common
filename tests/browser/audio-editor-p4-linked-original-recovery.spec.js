/* SPDX-License-Identifier: AGPL-3.0-only */
import { writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, toneA, toneB } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseCommandAction, chooseExportProjectFileAction, chooseNestedCommandAction, chooseDropdown, closeDialog, openExportDialog, waitForEditor, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { installLinkedAudioBridge } from './helpers/linked-audio-relink-fixture.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';
import { encodeAiff } from '../../src/common/editor/aiff.js';
import { decodeAudacitySampleBlock } from '../../src/common/editor/audacity-sample-block.js';
import { readDawprojectArchive } from '../../src/common/editor/dawproject-archive.ts';
import { assertPcmChannelsEqual } from '../helpers/assert-pcm-samples.ts';
import { readWavePcm } from '../helpers/read-wave-pcm.ts';
import { encodeWav } from '../../src/common/editor/wav.js';
import { inspectWavBlobPcm } from '../../src/common/editor/wav-import.js';
import { loadStoredSourceChannels } from '../../src/common/editor/clip-time-pitch-cache-channels.js';
import { createProjectStore } from '../../src/common/editor/storage.js';
import { createSoundscaperScapeNativeRuntime } from '../../src/soundscaper/editor-scape-native.ts';

test('a saved project stays editable when linked-original reconciliation is unavailable at startup', async ({ page, context }) => {
	await installLinkedAudioBridge(page);
	const editor = await bootEditor(page, '/embed/en/');
	await editor.locator('[data-project-bin-input]').setInputFiles(toneB);
	await editor.locator('[data-project-bin-item]').first().getByRole('button', { name: /Add to timeline/u }).click();
	await editor.getByRole('button', { name: 'Link WAV', exact: true }).click();
	await expect(editor.locator('[data-project-bin-item]')).toHaveCount(2);
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	const projectId = await editor.getAttribute('data-project-id');
	const before = await persistedProject(page, projectId);
	const url = page.url();

	const reopened = await context.newPage();
	await page.close();
	await installLinkedAudioBridge(reopened, undefined, { failReconciliation: true });
	await reopened.goto(url);
	const active = await waitForEditor(reopened);
	await expect(active).toHaveAttribute('data-project-id', projectId);
	await waitForProjectActivation(active);
	await expect.poll(() => reopened.evaluate(() => globalThis.__projectBinLinkedAudioFixture.reconciliations)).toBe(1);
	await expect(reopened.getByRole('dialog', { name: 'Project recovery', exact: true })).toBeHidden();
	await chooseNestedCommandAction(reopened, active, 'Tracks', ['Add new track', 'Audio track']);
	await expect(active.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	await expect.poll(async () => (await persistedProject(reopened, projectId)).tracks.length).toBe(before.tracks.length + 1);
	const edited = await persistedProject(reopened, projectId);
	expect(edited.clips).toEqual(before.clips);
	expect(edited.sources).toEqual(before.sources);
	await reopened.close();
});

test('a linked timeline can play after the registry recovers in the same project session', async ({ page, context }) => {
	test.setTimeout(90_000);
	await installLinkedAudioBridge(page);
	const editor = await bootEditor(page, '/embed/en/');
	await editor.getByRole('button', { name: 'Link WAV', exact: true }).click();
	await editor.locator('[data-project-bin-item]').first().getByRole('button', { name: /Add to timeline/u }).click();
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	const reference = await exportPcm(page, editor);
	const projectId = await editor.getAttribute('data-project-id');
	const before = await persistedProject(page, projectId);
	const url = page.url();

	const offline = await context.newPage();
	await page.close();
	await installLinkedAudioBridge(offline, undefined, { registryUnavailable: true });
	await offline.goto(url);
	const active = await waitForEditor(offline);
	await expect(active).toHaveAttribute('data-project-id', projectId);
	await waitForProjectActivation(active);
	await expect(offline.getByRole('dialog', { name: 'Project recovery', exact: true })).toBeHidden();
	await expect(active).toHaveAttribute('data-clip-count', '1');
	await chooseNestedCommandAction(offline, active, 'Tracks', ['Add new track', 'Audio track']);
	await expect.poll(async () => (await persistedProject(offline, projectId)).tracks.length).toBe(before.tracks.length + 1);
	const edited = await persistedProject(offline, projectId);
	expect(edited.clips).toEqual(before.clips);
	expect(edited.sources).toEqual(before.sources);
	await active.getByRole('button', { name: 'Play', exact: true }).click();
	await expect(offline.getByRole('alert').filter({ hasText: 'Local audio sources are missing' })).toBeVisible();

	await offline.evaluate(() => { globalThis.__projectBinLinkedAudioFixture.registryUnavailable = false; });
	await active.getByRole('button', { name: 'Play', exact: true }).click();
	await expect(active.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
	await expect.poll(() => offline.evaluate(() => globalThis.__projectBinLinkedAudioFixture.rangeRequests.length)).toBeGreaterThan(0);
	await active.getByRole('button', { name: 'Stop', exact: true }).click();
	await expect(active).toHaveAttribute('data-project-id', projectId);
	expect(await exportPcm(offline, active)).toEqual(reference);
	await offline.close();
});

test('a scrub drag moves the cursor offline and auditions a restored linked original on the next drag', async ({ page, context }) => {
	await installLinkedAudioBridge(page, undefined, { audioOnly: true });
	const editor = await bootEditor(page, '/embed/en/');
	await chooseCommandAction(page, editor, 'File', 'Link WAV');
	await editor.locator('[data-project-bin-item]').first().getByRole('button', { name: /Add to timeline/u }).click();
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	const projectId = await editor.getAttribute('data-project-id');
	const projectUrl = page.url();

	const offline = await context.newPage();
	await page.close();
	await installLinkedAudioBridge(offline, undefined, { registryUnavailable: true, audioOnly: true });
	await offline.addInitScript(() => {
		let scheduledGrains = 0;
		Object.defineProperty(globalThis, '__scheduledLinkedScrubGrains', { get: () => scheduledGrains, configurable: true });
		const Worklet = globalThis.AudioWorkletNode;
		globalThis.AudioWorkletNode = class extends Worklet {
			constructor(...args) {
				super(...args);
				if (args[1] !== 'kw-audio-chunk-stream') return;
				const postMessage = this.port.postMessage.bind(this.port);
				this.port.postMessage = (message, ...transfer) => {
					postMessage(message, ...transfer);
					if (message.type === 'play-stream') scheduledGrains++;
				};
			}
		};
	});
	await offline.goto(projectUrl);
	const active = await waitForEditor(offline);
	await expect(active).toHaveAttribute('data-project-id', projectId);
	await waitForProjectActivation(active);
	const playhead = active.getByRole('slider', { name: 'Playhead', exact: true });
	const cursor = playhead.locator('.playhead-cursor__icon');
	const ranges = () => offline.evaluate(() => globalThis.__projectBinLinkedAudioFixture.rangeRequests.length);
	const grains = () => offline.evaluate(() => globalThis.__scheduledLinkedScrubGrains);
	await playhead.press('Home');
	await expect(playhead).toHaveAttribute('aria-valuenow', '0');
	const origin = await cursor.boundingBox();
	expect(origin).not.toBeNull();
	const x = origin.x + origin.width / 2, y = origin.y + origin.height / 2;
	await offline.mouse.move(x, y);
	await offline.mouse.down();
	try {
		await offline.mouse.move(x + 24, y, { steps: 4 });
		await expect.poll(async () => Number(await playhead.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
		expect(await ranges()).toBe(0);
		expect(await grains()).toBe(0);
	} finally { await offline.mouse.up(); }
	await expect(offline.getByRole('alert').filter({ hasText: 'Local audio sources are missing' })).toBeHidden();

	await offline.evaluate(() => { globalThis.__projectBinLinkedAudioFixture.registryUnavailable = false; });
	await playhead.press('Home');
	await expect(playhead).toHaveAttribute('aria-valuenow', '0');
	await offline.mouse.move(x, y);
	await offline.mouse.down();
	try {
		await offline.mouse.move(x + 24, y, { steps: 4 });
		await expect.poll(async () => Number(await playhead.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
		await expect.poll(ranges).toBeGreaterThan(0);
		await expect.poll(grains).toBeGreaterThan(0);
	} finally { await offline.mouse.up(); }
	await expect(active).toHaveAttribute('data-project-id', projectId);
	await expect(offline.getByRole('alert').filter({ hasText: 'Local audio sources are missing' })).toBeHidden();
	await offline.close();
});

for (const [format, label] of [['wav', 'WAV export'], ['aup3', 'AUP3 export'], ['aup4', 'AUP4 export'],
	['scape-save', 'Save project'], ['scape-copy', 'Export project file'], ['dawproject', 'DAWproject export']]) test(
	`${label} retries a restored linked original before opening its destination`, async ({ page, context }, testInfo) => {
		test.setTimeout(90_000);
		await installLinkedAudioBridge(page, undefined, { audioOnly: true });
		const editor = await bootEditor(page, '/embed/en/');
		await chooseCommandAction(page, editor, 'File', 'Link WAV');
		await editor.locator('[data-project-bin-item]').first().getByRole('button', { name: /Add to timeline/u }).click();
		await expect(editor).toHaveAttribute('data-clip-count', '1');
		const reference = format === 'wav' ? await exportPcm(page, editor) : null;
		const projectId = await editor.getAttribute('data-project-id');
		const projectUrl = page.url();
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');

		const offline = await context.newPage();
		await page.close();
		await installLinkedAudioBridge(offline, undefined, { registryUnavailable: true, audioOnly: true });
		await offline.goto(projectUrl);
		const reopened = await waitForEditor(offline);
		await expect(reopened).toHaveAttribute('data-project-id', projectId);
		await waitForProjectActivation(reopened);
		await expect(reopened).toHaveAttribute('data-clip-count', '1');
		await offline.evaluate(() => { globalThis.__projectBinLinkedAudioFixture.registryUnavailable = false; });
		if (format === 'wav') {
			expect(await exportPcm(offline, reopened)).toEqual(reference);
		} else if (format === 'dawproject') {
			await chooseNestedCommandAction(offline, reopened, 'File', ['Export other', 'Export DAWproject']);
			await expect.poll(() => offline.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length)).toBe(1);
			const bytes = Uint8Array.from(await offline.evaluate(() => Array.from(globalThis.__projectBinLinkedAudioFixture.exports[0])));
			const archive = await readDawprojectArchive(new Blob([bytes]));
			try {
				const path = archive.entryNames.find(name => name.startsWith('audio/') && name.endsWith('.wav'));
				expect(path).toBeTruthy();
				const wav = await archive.readEntry(path);
				assertPcmChannelsEqual(readWavePcm(new Uint8Array(await wav.arrayBuffer())).channels,
					readWavePcm(toneA.buffer).channels, format);
			} finally { await archive.close(); }
		} else if (format.startsWith('scape-')) {
			if (format === 'scape-save') await chooseCommandAction(offline, reopened, 'File', 'Save project');
			else await chooseExportProjectFileAction(offline, reopened);
			await expect.poll(() => offline.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length)).toBe(1);
			const bytes = Uint8Array.from(await offline.evaluate(() => Array.from(globalThis.__projectBinLinkedAudioFixture.exports[0])));
			const recipient = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: crypto.randomUUID() });
			try {
				const { project: restored, readOnly } = await createSoundscaperScapeNativeRuntime().importScapeProject(new Blob([bytes]), recipient);
				expect(readOnly).toBe(false);
				expect(restored.clips).toHaveLength(1);
				expect(restored.sources).toHaveLength(1);
				const channels = await loadStoredSourceChannels(recipient, restored.sources[0]);
				assertPcmChannelsEqual(channels, readWavePcm(toneA.buffer).channels, format);
			} finally { await recipient.close(); }
		} else {
			await chooseNestedCommandAction(offline, reopened, 'File', ['Export other', `Export ${format.toUpperCase()}`]);
			await expect.poll(() => offline.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length), { timeout: 25_000 }).toBe(1);
			const bytes = Uint8Array.from(await offline.evaluate(() => Array.from(globalThis.__projectBinLinkedAudioFixture.exports[0])));
			expect(new TextDecoder().decode(bytes.subarray(0, 16))).toBe('SQLite format 3\0');
			expect(new DataView(bytes.buffer).getUint32(60)).toBe(format === 'aup3' ? 0x03070000 : 0x04000001);
			// Compare the source blocks before any round-trip rendering applies clip envelopes.
			const archive = testInfo.outputPath(`recovered-original.${format}`);
			await writeFile(archive, bytes);
			const database = new DatabaseSync(archive, { readOnly: true });
			try {
				const blocks = database.prepare('SELECT sampleformat, samples FROM sampleblocks ORDER BY blockid').all();
				assertPcmChannelsEqual(blocks.map(row => decodeAudacitySampleBlock(row.samples, row.sampleformat)),
					readWavePcm(toneA.buffer).channels, format);
			} finally { database.close(); }
			await reopened.locator('[data-aup4-input]').setInputFiles({
				name: `recovered-original.${format}`, mimeType: 'application/x-audacity-project', buffer: Buffer.from(bytes),
			});
			await expect(reopened.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
			await expect(reopened).toHaveAttribute('data-clip-count', '1');
			await waitForProjectActivation(reopened);
			await expect(reopened).not.toHaveAttribute('data-project-id', projectId);
			const openedId = await reopened.getAttribute('data-project-id');
			await expect.poll(async () => (await persistedProject(offline, openedId))?.sources[0]?.frameCount).toBe(38_400);
		}
		const firstChoice = await offline.evaluate(() => globalThis.__projectBinLinkedAudioFixture.destinations[0]);
		expect(firstChoice.rangeRequests).toBeGreaterThan(0);
		await offline.close();
	},
);

for (const [extension, mimeType] of [['bw64', 'audio/bw64'], ['aifc', 'audio/aiff']]) test(
	`Link WAV in the File menu reopens a linked .${extension} with the same PCM`, async ({ page, context }) => {
		test.setTimeout(60_000);
		const samples = new Float32Array(24_000);
		samples.fill(0.25, 4_000, 20_000);
		const bytes = extension === 'bw64'
			? encodeWav([samples], { container: 'bw64', bitDepth: 16, dither: 'none', sampleRate: 48_000 })
			: encodeAiff([samples], { sampleFormat: 'float32', sampleRate: 48_000 });
		const original = { name: `original.${extension}`, mimeType, buffer: Buffer.from(bytes) };
		const media = { original, changed: toneB };
		await installLinkedAudioBridge(page, media, { audioOnly: true });
		const editor = await bootEditor(page, '/embed/en/');
		await expect(editor.getByRole('button', { name: 'Link WAV', exact: true })).toHaveCount(0);
		await chooseCommandAction(page, editor, 'File', 'Link WAV');
		await editor.locator('[data-project-bin-item]').first().getByRole('button', { name: /Add to timeline/u }).click();
		await expect(editor).toHaveAttribute('data-clip-count', '1');
		const reference = await exportPcm(page, editor);
		const pcm = await inspectWavBlobPcm(new Blob([reference]));
		expect(pcm.frameCount).toBe(samples.length);
		const rendered = new DataView(reference.buffer);
		const sampleOffset = pcm.dataOffset + 8_000 * pcm.blockAlign;
		expect(pcm.channelCount).toBe(2);
		expect(rendered.getFloat32(sampleOffset, true)).toBeCloseTo(0.25 * Math.SQRT1_2);
		expect(rendered.getFloat32(sampleOffset + 4, true)).toBeCloseTo(0.25 * Math.SQRT1_2);
		const id = await editor.getAttribute('data-project-id');
		const url = page.url();
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
		await expect.poll(async () => (await persistedProject(page, id)).sources[0]?.mimeType).toBe(mimeType);
		const reopened = await context.newPage();
		await page.close();
		await installLinkedAudioBridge(reopened, media, { audioOnly: true });
		await reopened.goto(url);
		const active = await waitForEditor(reopened);
		await expect(active).toHaveAttribute('data-project-id', id);
		await waitForProjectActivation(active);
		expect(await exportPcm(reopened, active)).toEqual(reference);
		await expect.poll(() => reopened.evaluate(() => globalThis.__projectBinLinkedAudioFixture.rangeRequests.length)).toBeGreaterThan(0);
		await reopened.close();
	},
);

for (const unavailable of [false, true]) test(`Recover preserves healthy media beside a ${unavailable ? 'missing' : 'present'} external WAV`, async ({ page, context }) => {
	test.setTimeout(90_000);
	await installLinkedAudioBridge(page);
	const editor = await bootEditor(page, '/embed/en/');
	await editor.locator('[data-project-bin-input]').setInputFiles(toneB);
	await editor.locator('[data-project-bin-item]').first().getByRole('button', { name: /Add to timeline/u }).click();
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	let reference = await exportPcm(page, editor);
	await editor.getByRole('button', { name: 'Link WAV', exact: true }).click();
	await editor.locator('[data-project-bin-item]').nth(1).getByRole('button', { name: /Add to timeline/u }).click();
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	if (!unavailable) reference = await exportPcm(page, editor);
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	const originalId = await editor.getAttribute('data-project-id'), url = page.url();
	const original = await persistedProject(page, originalId);
	const reopened = await context.newPage();
	// Retain a blank page while closing the editor: WebKit retires its automation
	// session when the context loses its last page. Navigate only after closure.
	await page.close();
	await installLinkedAudioBridge(reopened, { original: toneA, changed: toneB }, { unavailable });
	await reopened.goto(url);
	const active = await waitForEditor(reopened);
	if (!unavailable) {
		await expect(active).toHaveAttribute('data-project-id', originalId); await waitForProjectActivation(active);
		await chooseCommandAction(reopened, active, 'File', 'New'); await expect(active).not.toHaveAttribute('data-project-id', originalId);
		await waitForProjectActivation(active);
		await chooseNestedCommandAction(reopened, active, 'File', ['Project management', 'Recover a project']);
	}
	const dialog = reopened.getByRole('dialog', { name: 'Project recovery', exact: true }); await expect(dialog).toBeVisible();
	await dialog.getByLabel('Project to recover').selectOption(originalId);
	await expect(dialog.getByLabel('Saved version').locator('option').first()).toContainText(unavailable ? 'Needs repair' : 'Ready to recover');
	await dialog.getByRole('button', { name: 'Recover as a new project' }).click(); await expect(dialog).toBeHidden();
	await expect(active).toHaveAttribute('data-clip-count', unavailable ? '1' : '2'); await waitForProjectActivation(active);
	await expect(active.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	const copyId = await active.getAttribute('data-project-id'); expect(copyId).not.toBe(originalId);
	const copy = await persistedProject(reopened, copyId);
	expect(copy.sources.map(source => source.name)).toEqual(unavailable ? [toneB.name] : original.sources.map(source => source.name));
	expect(await persistedProject(reopened, originalId)).toEqual(original);
	const bytes = await exportPcm(reopened, active);
	const descriptor = await inspectWavBlobPcm(new Blob([bytes])); expect(descriptor.frameCount).toBe(38_400);
	const originalPcm = await inspectWavBlobPcm(new Blob([reference]));
	expect(descriptor.channelCount).toBe(originalPcm.channelCount);
	const expected = new DataView(reference.buffer), actual = new DataView(bytes.buffer);
	let error = 0;
	for (let frame = 0; frame < descriptor.frameCount; frame++) for (let channel = 0; channel < descriptor.channelCount; channel++) {
		error = Math.max(error, Math.abs(actual.getFloat32(descriptor.dataOffset + frame * descriptor.blockAlign + channel * 4, true)
			- expected.getFloat32(originalPcm.dataOffset + frame * originalPcm.blockAlign + channel * 4, true)));
	}
	expect(error).toBe(0);
	await reopened.close();
});

async function exportPcm(page, editor) {
	const count = await page.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length);
	const dialog = await openExportDialog(page, editor);
	await chooseDropdown(page, dialog.locator('[data-export-field="bitDepth"]'), '32-bit Float');
	await dialog.getByRole('button', { name: 'Export', exact: true }).click();
	await expect.poll(() => page.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length), { timeout: 15_000 }).toBe(count + 1);
	await closeDialog(dialog);
	return Uint8Array.from(await page.evaluate(() => Array.from(globalThis.__projectBinLinkedAudioFixture.exports.at(-1))));
}
