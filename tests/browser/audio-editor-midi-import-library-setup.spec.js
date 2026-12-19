/* SPDX-License-Identifier: AGPL-3.0-only */
import { expect, test } from './audio-editor-test-fixtures.js';
import { midiInstrument, selectMidiOption } from './audio-editor-midi-controls.js';
import { bootEditor, chooseNestedCommandAction, clipByName, disableNativeSavePicker, downloadBytes, importFiles } from './audio-editor-test-helpers.js';
import { exportSamples } from './helpers/round2-audio-export.js';
import { parseMidiFile, writeMidiFile } from '../../src/common/editor/midi-file.ts';

test('SMF File Import opens a complete track without an end marker and MIDI export restores it', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const events = [0, 0xff, 3, 5, 80, 105, 97, 110, 111, 0, 0x90, 60, 90, 0x83, 0x60, 0x80, 60, 81];
	const buffer = Buffer.from([77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, 1, 224, 77, 84, 114, 107, 0, 0, 0, events.length, ...events]);
	await importFiles(editor, [{ name: 'Incomplete marker.mid', mimeType: 'audio/midi', buffer }]);
	await expect(clipByName(editor, 'Piano')).toBeVisible();
	const [download] = await Promise.all([
		page.waitForEvent('download'),
		chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export MIDI (beta)']),
	]);
	const exported = new Uint8Array(await downloadBytes(download));
	await download.delete();
	expect([...exported.slice(-4)]).toEqual([0, 0xff, 0x2f, 0]);
	const track = parseMidiFile(exported).tracks.find(track => track.name === 'Piano');
	expect(track?.notes.map(note => [note.pitch, note.startFrame, note.durationFrames, note.releaseVelocity]))
		.toEqual([[60, 0, 24_000, 81]]);
});

test('SMF File Import keeps a separate sostenuto track audible after the key release', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const buffer = Buffer.from(writeMidiFile({ sampleRate: 48000, tempos: [], signatures: [], tracks: [
		{ name: 'Pedal setup', notes: [], durationFrames: 48000, events: [
			{ frame: 4800, status: 0xb0, data: [66, 127] }, { frame: 38400, status: 0xb0, data: [66, 0] },
		] },
		{ name: 'Melody', notes: [{ id: 'key', pitch: 69, channel: 0, velocity: 100, startFrame: 0, durationFrames: 9600 }], durationFrames: 48000 },
	] }));
	await importFiles(editor, [{ name: 'Pedal.mid', mimeType: 'audio/midi', buffer }]);
	await clipByName(editor, 'Melody').click();
	await chooseNestedCommandAction(page, editor, 'Window', ['Piano roll (beta)']);
	await selectMidiOption(page, midiInstrument(editor), 'fluidsynth');
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
	const pcm = await exportSamples(page, editor);
	expect(pcm.slice(24000, 30000).reduce((peak, value) => Math.max(peak, Math.abs(value)), 0)).toBeGreaterThan(.01);
});
