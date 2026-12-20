/* SPDX-License-Identifier: AGPL-3.0-only */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, toneA } from './audio-editor-test-fixtures.js';
import {
	bootEditor, chooseFileAction, collectClientErrors, disableNativeSavePicker, downloadBytes, importFiles, openExportDialog, trackNameText,
} from './audio-editor-test-helpers.js';
import { installLinkedAudioBridge } from './helpers/linked-audio-relink-fixture.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';
import { createSesFixture } from '../helpers/ses-fixture.ts';
import { encodeWav } from '../../src/common/editor/wav.js';

function sessionFixture() {
	return createSesFixture({
		tracks: [{ name: 'Legacy voice', gain: 0.5 }],
		files: [{ path: 'C:\\recordings\\Voice.wav' }],
		clips: [{ startFrame: 480, lengthFrames: 960, sourceInFrame: 240 }],
	});
}

const availableCut = '<audioClip fileID="0" name="Available" startPoint="0" endPoint="1200" sourceInPoint="240" sourceOutPoint="1440"/>';
const offlineCutXml = '<audioClip fileID="0" name="Offline" startPoint="4800" endPoint="6000" sourceInPoint="12000" sourceOutPoint="13200" offline="true"/>';

function offlineSessionFixture(includeAvailable = false) {
	return Buffer.from(`<sesx><session sampleRate="48000" audioChannelType="stereo"><tracks>
		<audioTrack><trackParameters><name>Voice</name></trackParameters>${includeAvailable ? availableCut : ''}${offlineCutXml}
		</audioTrack></tracks></session><files><file id="0" relativePath="Voice.wav"/></files></sesx>`);
}

async function installSesBridge(page, { offlineCut = false } = {}) {
	const left = new Float32Array(2400).fill(0.125), right = new Float32Array(2400).fill(0.375);
	left.fill(0.75, 0, 240); right.fill(0.875, 0, 240);
	const media = { name: 'Voice.wav', mimeType: 'audio/wav',
		buffer: Buffer.from(encodeWav([left, right], { sampleRate: 48000, float: true })) };
	await installLinkedAudioBridge(page, { original: media, changed: media });
	const valid = offlineCut ? Uint8Array.from(offlineSessionFixture(true)) : sessionFixture();
	const malformed = valid.slice();
	malformed[0] = 0;
	await page.addInitScript(({ valid, malformed, wave, offlineCut }) => {
		const state = { nextSession: 0, releasedSessions: [], releasedReads: [], mediaRequests: [] };
		const bodies = [valid, malformed, wave].map(bytes => Uint8Array.from(bytes));
		const descriptors = bodies.map((body, index) => {
			const id = String(index + 1).repeat(64);
			const name = index === 2 ? 'Voice.wav' : index ? 'Broken.ses' : offlineCut ? 'Offline.sesx' : 'Legacy.ses';
			const readProfile = index === 2 ? 'linked-audio-range-v1' : 'selected-range-v1';
			return { id, name, readProfile, size: body.length, lastModified: 0,
				mimeType: index === 2 ? 'audio/wav' : 'application/octet-stream',
				url: `soundscaper-app://bundle/_desktop/read/${readProfile}/${id}/${name}` };
		});
		const nativeFetch = globalThis.fetch.bind(globalThis);
		globalThis.fetch = async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			const index = descriptors.findIndex(descriptor => descriptor.url === url);
			if (index < 0) return nativeFetch(input, init);
			const header = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('Range');
			const interval = /^bytes=(\d+)-(\d+)$/u.exec(header ?? '');
			if (!interval) return new Response(null, { status: 416 });
			const start = Number(interval[1]), end = Number(interval[2]), bytes = bodies[index].slice(start, end + 1);
			return new Response(bytes, { status: 206, headers: {
				'Accept-Ranges': 'bytes', 'Content-Length': String(bytes.length),
				'Content-Range': `bytes ${start}-${end}/${bodies[index].length}`, 'Content-Type': descriptors[index].mimeType,
			} });
		};
		Object.defineProperty(globalThis, '__legacySesFixture', { configurable: true, value: state });
		Object.defineProperty(globalThis, 'soundscaperDesktop', { configurable: true, value: { v1: {
			...globalThis.soundscaperDesktop.v1,
			chooseFiles: async () => [descriptors[state.nextSession]],
			resolveSesxMedia: async request => {
				state.mediaRequests.push(request);
				if (request.relativePath !== 'Voice.wav') throw new Error('SES media lookup must use the granted basename.');
				return { status: 'found', descriptor: descriptors[2] };
			},
			chooseSesxMediaFolder: async () => ({ status: 'cancelled' }),
			releaseSesxSession: async id => { state.releasedSessions.push(id); return true; },
			releaseRead: async id => { state.releasedReads.push(id); return true; },
		} } });
	}, { valid: [...valid], malformed: [...malformed], wave: [...media.buffer], offlineCut });
}

test('desktop File Open imports SES timing, source trim and gain, and exposes its limitations', async ({ page }) => {
	test.setTimeout(60_000);
	await installSesBridge(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await chooseFileAction(page, editor, 'Open');
	await expect(editor).toHaveAttribute('data-clip-count', '1', { timeout: 20_000 });
	await expect(trackNameText(editor).first()).toHaveText('Legacy voice');
	await expect(editor.locator('[data-status]')).toContainText('Delivery Report');
	await chooseFileAction(page, editor, 'Delivery Report');
	const report = page.getByRole('dialog', { name: 'Delivery Report', exact: true });
	await expect(report).toContainText('SES');
	await expect(report).toContainText(/partial|legacy/iu);
	await expect(report).toContainText(/effects/iu);
	await expect(report).toContainText(/envelopes/iu);
	await report.getByRole('button', { name: 'Close', exact: true }).last().click();
	const dialog = await openExportDialog(page, editor);
	await dialog.getByRole('button', { name: 'Export', exact: true }).click();
	await expect.poll(() => page.evaluate(() => globalThis.__projectBinLinkedAudioFixture.exports.length)).toBe(1);
	const rendered = await page.evaluate(async () => {
		const bytes = globalThis.__projectBinLinkedAudioFixture.exports[0];
		const buffer = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(Uint8Array.from(bytes).buffer);
		return { channels: buffer.numberOfChannels, frames: buffer.length,
			before: buffer.getChannelData(0)[479], left: buffer.getChannelData(0)[580], right: buffer.getChannelData(1)[580] };
	});
	expect(rendered).toMatchObject({ channels: 2, frames: 1440 });
	expect(rendered.before).toBeCloseTo(0, 4);
	expect(rendered.left).toBeCloseTo(0.0625, 4);
	expect(rendered.right).toBeCloseTo(0.1875, 4);
	const grants = await page.evaluate(() => globalThis.__legacySesFixture);
	expect(grants.mediaRequests).toHaveLength(1);
	expect(grants.releasedSessions).toContain('1'.repeat(64));
	expect(grants.releasedReads).toContain('1'.repeat(64));
});

async function beginBrowserAuditionOpen(page, editor, session) {
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await choosing).setFiles(session);
	const dialog = page.getByRole('dialog', { name: 'Open Audition session', exact: true });
	await expect(dialog).toBeVisible();
	return dialog;
}

const legacySessionUpload = { name: 'Legacy.ses', mimeType: 'application/octet-stream', buffer: Buffer.from(sessionFixture()) };
const voiceWave = (frames = 2400) => Buffer.from(encodeWav([new Float32Array(frames).fill(.25)], { sampleRate: 48_000, float: true }));

test('browser File Open keeps existing audio through cancel and deliberately opens a missing SES source offline', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [toneA]);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	const previousId = await editor.getAttribute('data-project-id');
	let dialog = await beginBrowserAuditionOpen(page, editor, legacySessionUpload);
	await expect(dialog).toContainText('Voice.wav');
	await expect(editor).toHaveAttribute('data-project-id', previousId);
	await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(dialog).toBeHidden();
	await expect(editor).toHaveAttribute('data-project-id', previousId);
	await expect(editor).toHaveAttribute('data-clip-count', '1');

	dialog = await beginBrowserAuditionOpen(page, editor, legacySessionUpload);
	await dialog.getByRole('button', { name: 'Open with missing audio', exact: true }).click();
	await expect(editor).not.toHaveAttribute('data-project-id', previousId);
	const importedId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => {
		const project = await persistedProject(page, importedId);
		const clip = project?.clips[0];
		const source = project?.sources.find(source => source.id === clip?.sourceId);
		return { placement: clip?.timelineStartFrame, trim: clip?.sourceStartFrame, duration: clip?.durationFrames,
			offline: source?.opaqueExtensions?.['soundscaper.interchange']?.offline };
	}).toEqual({ placement: 480, trim: 240, duration: 960, offline: true });
	expect((await persistedProject(page, previousId))?.clips).toHaveLength(1);
});

test('browser File Open activates an Audition session with explicitly selected companion audio', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const previousId = await editor.getAttribute('data-project-id');
	const dialog = await beginBrowserAuditionOpen(page, editor, legacySessionUpload);
	await expect(editor).toHaveAttribute('data-project-id', previousId);
	const choosing = page.waitForEvent('filechooser');
	await dialog.getByRole('button', { name: 'Choose audio files', exact: true }).click();
	await (await choosing).setFiles({ name: 'Voice.wav', mimeType: 'audio/wav', buffer: voiceWave() });
	await expect(dialog).toBeHidden();
	await expect(editor).not.toHaveAttribute('data-project-id', previousId);
	const projectId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => {
		const project = await persistedProject(page, projectId);
		const clip = project?.clips[0];
		return { timeline: clip?.timelineStartFrame, trim: clip?.sourceStartFrame,
			sources: project?.sources.map(source => [source.name, source.frameCount, source.sampleRate]) };
	}).toEqual({ timeline: 480, trim: 240, sources: [['Voice.wav', 2400, 48_000]] });
});

test('a short Audition cut keeps its offline tail through a portable Scape copy', async ({ page, createBrowserContext }) => {
	await disableNativeSavePicker(page);
	const errors = collectClientErrors(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const previousId = await editor.getAttribute('data-project-id');
	const dialog = await beginBrowserAuditionOpen(page, editor, legacySessionUpload);
	const choosing = page.waitForEvent('filechooser');
	await dialog.getByRole('button', { name: 'Choose audio files', exact: true }).click();
	await (await choosing).setFiles({ name: 'Voice.wav', mimeType: 'audio/wav', buffer: voiceWave(960) });
	await expect(dialog).toContainText('Voice.wav');
	await dialog.getByRole('button', { name: 'Open with missing audio', exact: true }).click();
	await expect(editor).not.toHaveAttribute('data-project-id', previousId);
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	const projectId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => cutRanges(await persistedProject(page, projectId))).toEqual([
		[480, 720, 240, 720, false], [1200, 240, 960, 240, true],
	]);

	const downloading = page.waitForEvent('download');
	await chooseFileAction(page, editor, 'Save project');
	const download = await downloading;
	expect(download.suggestedFilename()).toMatch(/\.sscape$/u);
	const bytes = await downloadBytes(download);

	const receiverContext = await createBrowserContext();
	const receiver = await receiverContext.newPage();
	const receiverErrors = collectClientErrors(receiver);
	const receiverEditor = await bootEditor(receiver, '/embed/en/', { showProjectBin: false });
	const opening = receiver.waitForEvent('filechooser');
	await chooseFileAction(receiver, receiverEditor, 'Open');
	await (await opening).setFiles({ name: download.suggestedFilename(), mimeType: 'application/zip', buffer: Buffer.from(bytes) });
	await expect(receiverEditor).toHaveAttribute('data-project-id', projectId);
	await expect(receiverEditor).toHaveAttribute('data-clip-count', '2');
	await expect.poll(async () => cutRanges(await persistedProject(receiver, projectId))).toEqual([
		[480, 720, 240, 720, false], [1200, 240, 960, 240, true],
	]);
	expect([...errors, ...receiverErrors]).toEqual([]);

	function cutRanges(project) {
		return project?.clips.map(clip => {
			const source = project.sources.find(source => source.id === clip.sourceId);
			return [clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames,
				source?.opaqueExtensions?.['soundscaper.interchange']?.offline === true];
		});
	}
});

test('browser File Open uses explicitly selected Audition folder paths for duplicate basenames', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	test.skip(!await page.evaluate(() => 'webkitdirectory' in HTMLInputElement.prototype), 'The browser must support the native folder input.');
	const previousId = await editor.getAttribute('data-project-id');
	const session = Buffer.from(`<sesx><session sampleRate="48000" audioChannelType="mono"><tracks><audioTrack>
		<audioClip fileID="1" name="First" startPoint="0" endPoint="960" sourceInPoint="0" sourceOutPoint="960"/>
		<audioClip fileID="2" name="Second" startPoint="960" endPoint="1920" sourceInPoint="0" sourceOutPoint="960"/>
		</audioTrack></tracks></session><files><file id="1" relativePath="First/Voice.wav"/><file id="2" relativePath="Second/Voice.wav"/></files></sesx>`);
	const folder = await mkdtemp(join(tmpdir(), 'audition-companions-'));
	try {
		await Promise.all(['First', 'Second'].map(name => mkdir(join(folder, name))));
		await Promise.all([writeFile(join(folder, 'First', 'Voice.wav'), voiceWave(1200)), writeFile(join(folder, 'Second', 'Voice.wav'), voiceWave(1800))]);
		const dialog = await beginBrowserAuditionOpen(page, editor, { name: 'Two voices.sesx', mimeType: 'application/xml', buffer: session });
		const choosing = page.waitForEvent('filechooser');
		await dialog.getByRole('button', { name: 'Choose audio folder', exact: true }).click();
		await (await choosing).setFiles(folder);
		await expect(editor).not.toHaveAttribute('data-project-id', previousId);
		const importedId = await editor.getAttribute('data-project-id');
		await expect.poll(async () => {
			const project = await persistedProject(page, importedId);
			return project?.clips.map(clip => [clip.title, project.sources.find(source => source.id === clip.sourceId)?.frameCount]);
		}).toEqual([['First', 1200], ['Second', 1800]]);
	} finally { await rm(folder, { recursive: true, force: true }); }
});

test('browser File Import consumes the selected Audition companion once and retains unrelated audio', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const previousId = await editor.getAttribute('data-project-id');
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Import');
	await (await choosing).setFiles([
		legacySessionUpload,
		{ name: 'Voice.wav', mimeType: 'audio/wav', buffer: voiceWave() },
		{ name: 'Room.wav', mimeType: 'audio/wav', buffer: voiceWave() },
	]);
	await expect(editor).not.toHaveAttribute('data-project-id', previousId);
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	const importedId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => (await persistedProject(page, importedId))?.sources.map(source => source.name).sort())
		.toEqual(['Room.wav', 'Voice.wav']);
});

test('browser File Open preserves explicitly offline SESX cut geometry across reload', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await importFiles(editor, [toneA]);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	const previousId = await editor.getAttribute('data-project-id');
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await choosing).setFiles({ name: 'Offline.sesx', mimeType: 'application/xml', buffer: offlineSessionFixture() });
	await expect(editor).not.toHaveAttribute('data-project-id', previousId);
	const importedId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => {
		const project = await persistedProject(page, importedId);
		const clip = project?.clips.find(clip => clip.title === 'Offline');
		const source = project?.sources.find(source => source.id === clip?.sourceId);
		return { placement: clip?.timelineStartFrame, trim: clip?.sourceStartFrame, duration: clip?.durationFrames,
			sourceDuration: clip?.sourceDurationFrames, reference: source?.opaqueExtensions?.['soundscaper.interchange'] };
	}).toEqual({ placement: 4800, trim: 12000, duration: 1200, sourceDuration: 1200,
		reference: { format: 'sesx', mediaId: '0', path: 'Voice.wav', offline: true, channelMapStatus: 'implicit' } });
	expect((await persistedProject(page, previousId))?.clips).toHaveLength(1);
	await page.reload();
	await expect(editor).toHaveAttribute('data-editor-ready', 'true');
	await expect(editor).toHaveAttribute('data-project-id', importedId);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
});

test('desktop SESX keeps an offline cut and its trim across a local project reopen', async ({ page }) => {
	await installSesBridge(page, { offlineCut: true });
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await chooseFileAction(page, editor, 'Open');
	await expect(editor).toHaveAttribute('data-clip-count', '2', { timeout: 20_000 });
	const projectId = await editor.getAttribute('data-project-id');
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	await expect.poll(async () => {
		const project = await persistedProject(page, projectId);
		const clip = project?.clips.find(clip => clip.title === 'Offline');
		const source = project?.sources.find(source => source.id === clip?.sourceId);
		return { placement: clip?.timelineStartFrame, trim: clip?.sourceStartFrame, duration: clip?.durationFrames,
			sourceDuration: clip?.sourceDurationFrames, reference: source?.opaqueExtensions?.['soundscaper.interchange'] };
	}).toEqual({ placement: 4800, trim: 12000, duration: 1200, sourceDuration: 1200,
		reference: { format: 'sesx', mediaId: '0', path: 'Voice.wav', offline: true, channelMapStatus: 'implicit' } });
	await page.reload();
	await expect(editor).toHaveAttribute('data-editor-ready', 'true');
	await expect(editor).toHaveAttribute('data-project-id', projectId);
	await expect(editor).toHaveAttribute('data-clip-count', '2');
});

test('a malformed desktop SES releases its media grant and preserves the open project', async ({ page }) => {
	await installSesBridge(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	await chooseFileAction(page, editor, 'Open');
	await expect(editor).toHaveAttribute('data-clip-count', '1', { timeout: 20_000 });
	const projectId = await editor.getAttribute('data-project-id');
	await page.evaluate(() => { globalThis.__legacySesFixture.nextSession = 1; });
	await chooseFileAction(page, editor, 'Open');
	await expect(page.getByRole('alert')).toContainText('A legacy SES session must start with COOLNESS.');
	await expect(editor).toHaveAttribute('data-project-id', projectId);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect.poll(() => page.evaluate(() => globalThis.__legacySesFixture.releasedSessions)).toContain('2'.repeat(64));
	await expect.poll(() => page.evaluate(() => globalThis.__legacySesFixture.releasedReads)).toContain('2'.repeat(64));
});
