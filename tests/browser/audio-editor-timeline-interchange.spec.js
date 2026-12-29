/* SPDX-License-Identifier: AGPL-3.0-only */

import { strFromU8, unzipSync } from 'fflate';
import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseFileAction, chooseNestedCommandAction, clipByName, disableNativeSavePicker, downloadBytes, importFiles } from './audio-editor-test-helpers.js';
import { createOtioExport } from '../../src/common/editor/otio-export.ts';
import { encodeWav } from '../../src/common/editor/wav.js';
import { createDeterministicAvFixture } from './fixtures/deterministic-av-media.js';
import { pausedIntraVideoFile } from './fixtures/video-paused-preview-media.js';
import { persistedProject } from './helpers/complex-editing-workflows.js';
import { editorDatabaseName } from './helpers/editor-databases.js';
import { createFixtureArray, createFixtureSamples } from '../helpers/generated-fixture-arrays.ts';

function fixtures(storageKey = 'voice.wav') {
	const { text } = createOtioExport({ sequenceRate: { num: 25, den: 1 }, project: {
		id: 'timeline', title: 'Interchange voice', sampleRate: 48_000,
		sources: [{ id: 'source', name: 'voice.wav', storageKey, kind: 'audio' }],
		clips: [{ id: 'clip', kind: 'audio', sourceId: 'source', title: 'Phrase', timelineStartFrame: 24_000, durationFrames: 24_000, sourceStartFrame: 12_000 }],
		tracks: [{ id: 'voice', type: 'audio', name: 'Dialogue', clipIds: ['clip'] }],
	} });
	return [{ name: 'voice.otio', mimeType: 'application/json', buffer: Buffer.from(text) },
		{ name: 'voice.wav', mimeType: 'audio/wav', buffer: Buffer.from(encodeWav([new Float32Array(48_000).fill(.25)], { sampleRate: 48_000, float: true })) }];
}

test('a timeline and its media companion can be imported with a separate recording', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const [timeline, companion] = fixtures();
	const recording = { ...companion, name: 'Additional take.wav' };
	await importFiles(editor, [timeline, companion, recording]);
	await expect(editor.getByRole('tab', { name: 'Interchange voice', exact: true })).toHaveAttribute('aria-selected', 'true');
	await expect(clipByName(editor, recording.name)).toHaveCount(1);
	await expect(editor.getByRole('group', { name: /^Phrase clip,/u })).toHaveCount(1);
	await expect(editor).toHaveAttribute('data-clip-count', '2');
});

test('File Import binds a valid OTIO alias when the exact companion is corrupt', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { defaultWorkspace: true });
	const [timeline, alias] = fixtures('media/original.wav');
	const corrupt = { name: 'original.wav', mimeType: 'audio/wav', buffer: Buffer.from('RIFF') };
	await importFiles(editor, [timeline, corrupt, alias]);
	await expect(editor.getByRole('tab', { name: 'Interchange voice', exact: true })).toHaveAttribute('aria-selected', 'true');
	await expect(editor.getByRole('group', { name: /^Phrase clip,/u })).toBeVisible();
	const projectId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => (await persistedProject(page, projectId))?.sources).toMatchObject([
		{ name: alias.name, channelCount: 1, frameCount: 48_000 },
	]);
});

test('File Import and portable Save keep the offline tail of an OTIO cut', async ({ page, browser }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { defaultWorkspace: true });
	const [timeline, companion] = fixtures();
	const buffer = Buffer.from(encodeWav([new Float32Array(18_000).fill(.25)], { sampleRate: 48_000, float: true }));
	await importFiles(editor, [timeline, { ...companion, buffer }]);
	await expect(editor.getByRole('group', { name: /^Phrase clip,/u })).toHaveCount(2);
	const geometry = {
		clips: [
			{ timelineStartFrame: 24_000, durationFrames: 6_000, sourceStartFrame: 12_000, sourceDurationFrames: 6_000 },
			{ timelineStartFrame: 30_000, durationFrames: 18_000, sourceStartFrame: 18_000, sourceDurationFrames: 18_000 },
		],
		sources: [{ frameCount: 18_000 }, { frameCount: 36_000, opaqueExtensions: { 'soundscaper.interchange': { format: 'otio', offline: true } } }],
	};
	const projectId = await editor.getAttribute('data-project-id');
	await expect.poll(() => persistedProject(page, projectId)).toMatchObject(geometry);
	const downloading = page.waitForEvent('download');
	await chooseFileAction(page, editor, 'Save project');
	const download = await downloading;
	const context = await browser.newContext();
	try {
		const reopened = await context.newPage();
		const receivingEditor = await bootEditor(reopened, '/embed/en/', { defaultWorkspace: true });
		const choosing = reopened.waitForEvent('filechooser');
		await chooseFileAction(reopened, receivingEditor, 'Open');
		await (await choosing).setFiles({ name: download.suggestedFilename(), mimeType: 'application/octet-stream', buffer: Buffer.from(await downloadBytes(download)) });
		await expect(receivingEditor).toHaveAttribute('data-project-id', projectId);
		await expect(receivingEditor.getByRole('group', { name: /^Phrase clip,/u })).toHaveCount(2);
		await expect.poll(() => persistedProject(reopened, projectId)).toMatchObject(geometry);
	} finally {
		await context.close();
		await download.delete();
	}
});

test('shared Import binds OTIO media, Export Other downloads embedded OMF, and shared Open restores it', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { defaultWorkspace: true });
	await importFiles(editor, fixtures());
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor.getByRole('group', { name: /^Phrase clip,/u })).toHaveCount(1);
	const downloading = page.waitForEvent('download');
	await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export OMF']);
	const download = await downloading;
	const bytes = Buffer.from(await downloadBytes(download));
	expect(download.suggestedFilename()).toBe('Interchange-voice.omf');
	const previousProject = await editor.getAttribute('data-project-id');
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await choosing).setFiles({ name: 'Restored.omf', mimeType: 'application/octet-stream', buffer: bytes });
	await expect(editor).not.toHaveAttribute('data-project-id', previousProject);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor.getByRole('group', { name: /^Phrase clip,/u })).toHaveCount(1);
	await download.delete();
	for (const [label, name, mimeType] of [['Export FCPXML', 'voice.fcpxml', 'application/xml'], ['Export edit list (EDL)', 'voice.edl', 'text/plain']]) {
		const exporting = page.waitForEvent('download');
		await chooseNestedCommandAction(page, editor, 'File', ['Export other', label]);
		const saved = await exporting;
		const currentProject = await editor.getAttribute('data-project-id');
		await importFiles(editor, [{ name, mimeType, buffer: Buffer.from(await downloadBytes(saved)) }, fixtures()[1]]);
		await expect(editor).not.toHaveAttribute('data-project-id', currentProject);
		await expect(editor).toHaveAttribute('data-clip-count', '1');
		await expect(editor.getByRole('group', { name: /^Phrase clip,/u })).toHaveCount(1);
		await saved.delete();
	}
});

test('Framescaper binds selected OTIO camera media through its exact source clock', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/framescaper/embed/en/', { defaultWorkspace: true });
	const rationalTime = (value) => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate: 25 });
	const text = JSON.stringify({ OTIO_SCHEMA: 'Timeline.1', name: 'Camera edit', tracks: { OTIO_SCHEMA: 'Stack.1', children: [
		{ OTIO_SCHEMA: 'Track.1', kind: 'Video', name: 'Picture', children: [{ OTIO_SCHEMA: 'Clip.1', name: 'Camera',
			source_range: { OTIO_SCHEMA: 'TimeRange.1', start_time: rationalTime(0), duration: rationalTime(10) },
			media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url: 'camera.webm' } }] },
	] } });
	await importFiles(editor, [{ name: 'camera.otio', mimeType: 'application/json', buffer: Buffer.from(text) }, createDeterministicAvFixture('camera.webm')]);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor.getByRole('group', { name: /^Video clip:/u })).toHaveCount(1);
	const exporting = page.waitForEvent('download');
	await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export OpenTimelineIO']);
	const download = await exporting;
	const otio = JSON.parse(Buffer.from(await downloadBytes(download)).toString('utf8'));
	expect(otio.tracks.children[0].children[0].media_reference.metadata['media.kw.soundscaper'].sourceName).toBe('camera.webm');
	await download.delete();
});

for (const [product, path] of [['soundscaper', '/embed/en/'], ['framescaper', '/framescaper/embed/en/']]) {
	test(`${product} imports a SoundCraft picture cut with measured companion timing`, async ({ page }) => {
		const editor = await bootEditor(page, path, { defaultWorkspace: true });
		const session = {
			format_version: 1, name: 'Camera edit', sample_rate: 48_000, frame_rate: 'Fps25', sources: [],
			videos: [{ id: 1, name: 'Camera', path: 'camera.mp4', width: 64, height: 64, frame_rate: 25, duration: 1 }],
			tracks: [{ id: 2, name: 'Picture', kind: 'Video', active_playlist: 0,
				playlists: [{ name: 'Active', clips: [{ id: 3, name: 'Camera cut', start: 48_000, length: 3840,
					content: { Video: { source: 1, offset: 1920 } } }] }] }],
		};
		await importFiles(editor, [{ name: 'Camera.scraft', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(session)) },
			{ ...pausedIntraVideoFile, name: 'camera.mp4' }]);
		await expect(editor.getByRole('group', { name: 'Video clip: Camera cut', exact: true })).toBeVisible();
		const projectId = await editor.getAttribute('data-project-id');
		await expect.poll(() => persistedProject(page, projectId, editorDatabaseName(product))).toMatchObject({
			clips: [{ kind: 'video', sequenceStartFrame: 25, sequenceFrameCount: 2, sourceInFrame: 1, sourceFrameCount: 2 }],
			sources: [{ kind: 'video', name: 'camera.mp4', sourceFrameCount: 4, timingDecision: { mode: 'exact' } }],
		});
	});
}

const timeRange = (value, duration) => ({ start_time: { value, rate: 25 }, duration: { value: duration, rate: 25 } });
const cameraCut = (name, path, sourceStart = 0, mediaStart = 0) => ({ OTIO_SCHEMA: 'Clip.1', name,
	source_range: timeRange(sourceStart, 2), media_reference: { target_url: path, available_range: timeRange(mediaStart, 4) } });

for (const [extension, text] of [
	['otio', JSON.stringify({ OTIO_SCHEMA: 'Timeline.1', name: 'Retained shot', tracks: { OTIO_SCHEMA: 'Stack.1', children: [
		{ OTIO_SCHEMA: 'Track.1', kind: 'Video', source_range: timeRange(2, 2), children: [
			cameraCut('Excluded camera', 'missing.mp4'), cameraCut('Kept camera', 'kept.mp4', -99, -100),
		] },
	] } })],
	['fcpxml', `<fcpxml><resources><format id="format" frameDuration="1/25s"/>
		<asset id="missing" hasVideo="1" src="missing.mp4"/>
		<asset id="kept" hasVideo="1" src="kept.mp4"/>
		</resources><project name="Retained shot"><sequence format="format"><spine>
		<asset-clip name="Excluded camera" ref="missing" duration="2/25s" enabled="0"/>
		<asset-clip name="Kept camera" ref="kept" offset="0s" start="1/25s" duration="2/25s"/>
		</spine></sequence></project></fcpxml>`],
]) test(`Framescaper previews retained ${extension} picture without the excluded media`, async ({ page }) => {
	const editor = await bootEditor(page, '/framescaper/embed/en/', { defaultWorkspace: true });
	await importFiles(editor, [{ name: `retained.${extension}`, mimeType: 'text/plain', buffer: Buffer.from(text) },
		{ ...pausedIntraVideoFile, name: 'kept.mp4' }]);
	await expect(editor.getByRole('tab', { name: 'Retained shot', exact: true })).toHaveAttribute('aria-selected', 'true');
	await expect(editor.getByRole('group', { name: 'Video clip: Kept camera', exact: true })).toBeVisible();
	await expect(editor.getByRole('group', { name: 'Video clip: Excluded camera', exact: true })).toHaveCount(0);
	const preview = editor.locator('[data-video-preview]');
	await expect(preview).toHaveAttribute('data-renderable-clip-count', '1');
	await expect(preview).toHaveAttribute('data-video-preview-visual-pending', 'false');
	await expect(preview).toHaveAttribute('data-video-preview-visual-error', '');
});

for (const [sampleRate, channelCount] of [[48_000, 2], [44_100, 2], [44_100, 1]]) test(`timeline Relink reconnects an unbound OTIO original at ${sampleRate} Hz with ${channelCount} channels without moving its cuts`, async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const time = value => ({ OTIO_SCHEMA: 'RationalTime.1', rate: 48_000, value });
	const range = (start, duration) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: time(start), duration: time(duration) });
	const cut = (name, start, duration) => ({ OTIO_SCHEMA: 'Clip.1', name, source_range: range(start, duration),
		media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url: 'media/Voice.wav', available_range: range(0, 48_000) } });
	const timeline = { OTIO_SCHEMA: 'Timeline.1', name: 'Offline dialogue', tracks: { OTIO_SCHEMA: 'Stack.1', children: [
		{ OTIO_SCHEMA: 'Track.1', kind: 'Audio', children: [{ OTIO_SCHEMA: 'Gap.1', source_range: range(0, 24_000) },
			cut('Offline phrase', 12_000, 24_000), cut('Second cut', 36_000, 12_000)] },
	] } };
	const opening = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await opening).setFiles({ name: 'Dialogue.otio', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(timeline)) });
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	const first = clipByName(editor, 'Offline phrase');
	await expect(first).toBeVisible();
	const projectId = await editor.getAttribute('data-project-id');
	await expect.poll(async () => (await persistedProject(page, projectId))?.clips?.length).toBe(2);
	const original = await persistedProject(page, projectId);
	const geometry = ({ id, timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames }) =>
		[id, timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames];
	await first.locator('.clip-header').click({ button: 'right' });
	const relink = page.getByRole('menuitem', { name: 'Relink', exact: true });
	await expect(relink).toBeVisible();
	const choosing = page.waitForEvent('filechooser');
	await relink.click();
	const samples = new Float32Array(sampleRate).fill(.25);
	const channels = createFixtureArray(channelCount, () => samples);
	await (await choosing).setFiles({ name: 'Voice.wav', mimeType: 'audio/wav',
		buffer: Buffer.from(encodeWav(channels, { sampleRate, float: true })) });
	await expect.poll(async () => {
		const snapshot = await persistedProject(page, projectId);
		return Boolean(snapshot?.clips[0] && snapshot.clips[0].sourceId !== original.clips[0].sourceId);
	}).toBe(true);
	const restored = await persistedProject(page, projectId);
	expect(restored.clips.map(geometry)).toEqual(original.clips.map(clip => geometry({ ...clip,
		sourceStartFrame: clip.sourceStartFrame * sampleRate / 48_000,
		sourceDurationFrames: clip.sourceDurationFrames * sampleRate / 48_000,
	})));
	expect(restored.clips.map(clip => clip.sourceId)).toEqual([restored.sources[0].id, restored.sources[0].id]);
	expect(restored.sources).toMatchObject([{ sampleRate, channelCount, frameCount: sampleRate }]);
	expect(restored.projectBin.clips).toEqual([]);
	await editor.getByRole('button', { name: 'Undo', exact: true }).click();
	await expect.poll(async () => (await persistedProject(page, projectId))?.clips.map(clip => clip.sourceId))
		.toEqual(original.clips.map(clip => clip.sourceId));
	expect((await persistedProject(page, projectId)).clips.map(geometry)).toEqual(original.clips.map(geometry));
});

test('timeline Relink restores the authored CMX A2 channel from a full recording', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const choosingEdit = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	const edl = 'TITLE: Interview\n* FPS: 25\n001 AX A2 C 00:00:00:05 00:00:00:15 00:00:00:00 00:00:00:10\n* FROM CLIP: Dialogue.wav\n';
	await (await choosingEdit).setFiles({ name: 'Dialogue.edl', mimeType: 'text/plain', buffer: Buffer.from(edl) });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	const projectId = await editor.getAttribute('data-project-id');
	const offline = { format: 'edl', offline: true, channelIndices: [1] };
	await expect.poll(() => persistedProject(page, projectId)).toMatchObject({
		sources: [{ opaqueExtensions: { 'soundscaper.interchange': offline } }],
	});
	await editor.locator('.clip-header').click({ button: 'right' });
	const choosingRecording = page.waitForEvent('filechooser');
	await page.getByRole('menuitem', { name: 'Relink', exact: true }).click();
	const frameCount = 48_000;
	const left = new Float32Array(frameCount).fill(.25);
	const right = createFixtureSamples(frameCount, index => -(index % 17 + 3) / 32);
	await (await choosingRecording).setFiles({ name: 'Dialogue.wav', mimeType: 'audio/wav',
		buffer: Buffer.from(encodeWav([left, right], { sampleRate: 48_000, float: true })) });
	await expect.poll(() => persistedProject(page, projectId)).toMatchObject({
		clips: [{ timelineStartFrame: 0, durationFrames: 19_200, sourceStartFrame: 9_600, sourceDurationFrames: 19_200 }],
		sources: [{ sampleRate: 48_000, channelCount: 1, frameCount }],
	});
	const saving = page.waitForEvent('download');
	await chooseFileAction(page, editor, 'Save project');
	const download = await saving;
	try {
		const archive = unzipSync(await downloadBytes(download));
		const project = JSON.parse(strFromU8(archive['project.json']));
		const source = project.sources.find(entry => entry.id === project.clips[0].sourceId);
		const pcm = Buffer.from(archive[`audio/${source.id}.f32c`]);
		expect(pcm.readFloatLE(4)).toBe(right[0]);
		expect(pcm.readFloatLE(pcm.length - 4)).toBe(right[frameCount - 1]);
	} finally { await download.delete(); }
});

test('timeline Relink restores the authored FCPXML channel order from a full recording', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const xml = `<fcpxml version="1.10"><resources><format id="format" frameDuration="1/24s"/>
		<asset id="dialogue" hasAudio="1" audioSources="1" audioChannels="3" audioRate="48000" duration="1s">
		<media-rep kind="original-media" src="file:///Audio/Dialogue.wav"/></asset></resources>
		<library><event><project name="FCPXML dialogue"><sequence format="format" audioRate="48k" audioLayout="stereo"><spine>
		<clip name="Dialog" duration="1s"><audio ref="dialogue" srcID="1" srcCh="2,1" start="1/4s" duration="1/2s"/></clip>
		</spine></sequence></project></event></library></fcpxml>`;
	const opening = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await opening).setFiles({ name: 'Dialogue.fcpxml', mimeType: 'text/xml', buffer: Buffer.from(xml) });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	const projectId = await editor.getAttribute('data-project-id');
	await expect.poll(() => persistedProject(page, projectId)).toMatchObject({
		sources: [{ opaqueExtensions: { 'soundscaper.interchange': { format: 'fcpxml', offline: true, channelIndices: [1, 0] } } }],
	});
	const original = await persistedProject(page, projectId);
	const offlineId = original.clips[0].sourceId;
	await editor.locator('.clip-header').click({ button: 'right' });
	const choosing = page.waitForEvent('filechooser');
	await page.getByRole('menuitem', { name: 'Relink', exact: true }).click();
	const frameCount = 48_000;
	const left = createFixtureSamples(frameCount, frame => (frame % 23 - 7) / 64);
	const right = createFixtureSamples(frameCount, frame => (frame % 11 + 3) / 64);
	const third = new Float32Array(frameCount).fill(-.25);
	await (await choosing).setFiles({ name: 'Dialogue.wav', mimeType: 'audio/wav',
		buffer: Buffer.from(encodeWav([left, right, third], { sampleRate: 48_000, float: true })) });
	await expect.poll(async () => {
		const sourceId = (await persistedProject(page, projectId))?.clips?.[0]?.sourceId;
		return Boolean(sourceId && sourceId !== offlineId);
	}).toBe(true);
	await expect.poll(() => persistedProject(page, projectId)).toMatchObject({
		clips: [{ id: original.clips[0].id, timelineStartFrame: 0, durationFrames: 24_000, sourceStartFrame: 12_000, sourceDurationFrames: 24_000 }],
		sources: [{ sampleRate: 48_000, channelCount: 2, frameCount }],
	});
	const saving = page.waitForEvent('download');
	await chooseFileAction(page, editor, 'Save project');
	const download = await saving;
	try {
		const archive = unzipSync(await downloadBytes(download));
		const project = JSON.parse(strFromU8(archive['project.json']));
		const pcm = Buffer.from(archive[`audio/${project.clips[0].sourceId}.f32c`]);
		expect(pcm.readUInt32LE(0)).toBe(frameCount);
		expect(pcm.length).toBe(4 + 2 * frameCount * 4);
		for (const [channel, expected] of [right, left].entries()) {
			const mismatch = expected.findIndex((value, frame) => !Object.is(value, pcm.readFloatLE(4 + (channel * frameCount + frame) * 4)));
			expect(mismatch).toBe(-1);
		}
	} finally { await download.delete(); }
	await editor.getByRole('button', { name: 'Undo', exact: true }).click();
	await expect.poll(async () => (await persistedProject(page, projectId))?.clips?.[0]?.sourceId).toBe(offlineId);
});
