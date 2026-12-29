/* SPDX-License-Identifier: AGPL-3.0-only */

import { strFromU8, unzipSync } from 'fflate';
import { encodeWav } from '../../src/common/editor/wav.js';
import { libsndfileRifxSamples } from '../helpers/libsndfile-rifx-fixture.ts';
import { expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseExportProjectFileAction, chooseFileAction, disableNativeSavePicker, downloadBytes } from './audio-editor-test-helpers.js';
import { createFixtureArray } from '../helpers/generated-fixture-arrays.ts';

const frames = 4800;
const samples = new Float32Array(frames).fill(0.25);

function wave(container) {
	return Buffer.from(encodeWav([samples], { container, sampleRate: 48_000, bitDepth: 16, dither: 'none',
		markers: [{ sampleOffset: 1200, label: container === 'bw64' ? 'BW64 cue' : 'WAV cue' }],
	}));
}

function caf() {
	const bytes = Buffer.alloc(68 + frames * 4);
	bytes.write('caff'); bytes.writeUInt16BE(1, 4);
	bytes.write('desc', 8); bytes.writeBigUInt64BE(32n, 12);
	bytes.writeDoubleBE(44_100, 20); bytes.write('lpcm', 28);
	[1, 4, 1, 1, 32].forEach((value, index) => bytes.writeUInt32BE(value, 32 + index * 4));
	bytes.write('data', 52); bytes.writeBigUInt64BE(BigInt(frames * 4 + 4), 56);
	for (let frame = 0; frame < frames; frame++) bytes.writeFloatBE(-0.5, 68 + frame * 4);
	return bytes;
}

test('File Import decodes WAV and CAF with libsndfile and keeps BW64 on the maintained reader', async ({ page }) => {
	await disableNativeSavePicker(page);
	const payloads = [];
	page.on('request', request => { if (/\/sndfile-codec-[\w-]+\.wasm$/u.test(request.url())) payloads.push(request.url()); });
	const editor = await bootEditor(page, '/embed/en/');
	const bw64Picker = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Import');
	await (await bw64Picker).setFiles({ name: 'broadcast.bw64', mimeType: 'audio/wav', buffer: wave('bw64') });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	expect(payloads).toHaveLength(0);
	const pcmPicker = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Import');
	await (await pcmPicker).setFiles({ name: 'ordinary.wav', mimeType: 'audio/wav', buffer: wave('auto') });
	await expect(editor).toHaveAttribute('data-clip-count', '2');
	expect(payloads.length).toBeGreaterThan(0);
	const cafPicker = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Import');
	await (await cafPicker).setFiles({ name: 'float.caf', mimeType: 'audio/x-caf', buffer: caf() });
	await expect(editor).toHaveAttribute('data-clip-count', '3');
	const saving = page.waitForEvent('download');
	await chooseExportProjectFileAction(page, editor);
	const archive = unzipSync(await downloadBytes(await saving));
	const project = JSON.parse(strFromU8(archive['project.json']));
	for (const [name, sampleRate, sample] of [['broadcast.bw64', 48_000, 0.25], ['ordinary.wav', 48_000, 0.25], ['float.caf', 44_100, -0.5]]) {
		const source = project.sources.find(entry => entry.name === name);
		expect(source).toMatchObject({ sampleRate, frameCount: frames, channelCount: 1 });
		const pcm = Buffer.from(archive[`audio/${source.id}.f32c`]);
		expect(pcm.readFloatLE(4)).toBe(sample);
		expect(pcm.readFloatLE(pcm.length - 4)).toBe(sample);
	}
	expect(project.timelineAnnotations.map(annotation => annotation.name).sort()).toEqual(['BW64 cue', 'WAV cue']);
});

test('File Open keeps exact PCM from an extensionless big-endian WAVE', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const originalProject = await editor.getAttribute('data-project-id');
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	const name = 'Big-endian field take';
	await (await choosing).setFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(libsndfileRifxSamples('s24')) });
	await expect(editor).not.toHaveAttribute('data-project-id', originalProject);
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	const saving = page.waitForEvent('download');
	await chooseExportProjectFileAction(page, editor);
	const download = await saving;
	try {
		const archive = unzipSync(await downloadBytes(download));
		const project = JSON.parse(strFromU8(archive['project.json']));
		const source = project.sources.find(entry => entry.name === name);
		expect(source).toMatchObject({ sampleRate: 48_000, frameCount: 4, channelCount: 1 });
		const pcm = Buffer.from(archive[`audio/${source.id}.f32c`]);
		expect(createFixtureArray(4, frame => pcm.readFloatLE(4 + frame * 4))).toEqual([.25, -.5, 6291455 / 8388608, -8388607 / 8388608]);
	} finally { await download.delete(); }
});

test('File Import keeps WAV PCM when only its byte rate is inconsistent', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const name = 'Recorder take.wav';
	const buffer = wave('auto');
	const formatChunk = buffer.indexOf('fmt ', 12);
	expect(formatChunk).toBeGreaterThanOrEqual(12);
	const byteRateOffset = formatChunk + 16;
	buffer.writeUInt32LE(buffer.readUInt32LE(byteRateOffset) - 1, byteRateOffset);
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Import');
	await (await choosing).setFiles({ name, mimeType: 'audio/wav', buffer });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor.locator('[data-status]')).toContainText('The WAV byte rate was corrected');
	const saving = page.waitForEvent('download');
	await chooseExportProjectFileAction(page, editor);
	const download = await saving;
	try {
		const archive = unzipSync(await downloadBytes(download));
		const project = JSON.parse(strFromU8(archive['project.json']));
		const source = project.sources.find(entry => entry.name === name);
		expect(source).toMatchObject({ sampleRate: 48_000, frameCount: frames, channelCount: 1 });
		const pcm = Buffer.from(archive[`audio/${source.id}.f32c`]);
		const restored = createFixtureArray(frames, frame => pcm.readFloatLE(4 + frame * 4));
		expect(restored.every(sample => sample === .25)).toBe(true);
	} finally { await download.delete(); }
});

test('the Project Bin chooser exposes PCM files even if the operating system reports a generic MIME type', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	const picker = editor.locator('[data-project-bin-input]');
	const accepted = (await picker.getAttribute('accept')).split(',');
	for (const suffix of ['.au', '.caf', '.iff', '.paf', '.sds', '.sf', '.snd', '.sph', '.voc', '.w64']) {
		expect(accepted).toContain(suffix);
	}
	await picker.setInputFiles({ name: 'A field recording.caf', mimeType: 'application/octet-stream', buffer: caf() });
	await expect(editor.getByRole('listitem', { name: 'Project bin: A field recording' })).toBeVisible();
});
