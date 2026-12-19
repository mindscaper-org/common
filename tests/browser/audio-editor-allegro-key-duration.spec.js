/* SPDX-License-Identifier: AGPL-3.0-only */
import { expect, test } from './audio-editor-test-fixtures.js';
import { selectMidiOption } from './audio-editor-midi-controls.js';
import { bootEditor, chooseNestedCommandAction, clipByName, importFiles } from './audio-editor-test-helpers.js';

test('Allegro File Import keeps notes with classic line endings and redundant timing fields', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await importFiles(editor, [{ name: 'Classic timing.gro', mimeType: 'text/plain',
		buffer: Buffer.from(['#track 0 Melody', '#offset .125', '#offset 0.125', 'T0 T0 V0 P64 U.5', ''].join('\r')) }]);
	await clipByName(editor, 'Melody').click();
	await chooseNestedCommandAction(page, editor, 'Window', ['Piano roll (beta)']);
	const note = editor.getByRole('group', { name: 'Note editor', exact: true });
	await selectMidiOption(page, note.getByRole('combobox', { name: 'Selected note', exact: true }), 1);
	await expect(note.getByRole('spinbutton', { name: 'Pitch (MIDI number)', exact: true })).toHaveValue('64');
	await expect(note.getByRole('spinbutton', { name: 'Note duration (seconds)', exact: true })).toHaveValue('0.5');
});

// The full key/duration matrix crosses controller, synthesis and archive boundaries in Node.
for (const fields of ['K64 Q']) test(`Allegro ${fields} retains its native implied note pitch`, async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await importFiles(editor, [{ name: 'Key duration.gro', mimeType: 'text/plain',
		buffer: Buffer.from(`#track 0\nT0 -tempor:120\nT0 V0 ${fields} L100\n`) }]);
	await chooseNestedCommandAction(page, editor, 'Window', ['Piano roll (beta)']);
	const note = editor.getByRole('group', { name: 'Note editor', exact: true });
	await selectMidiOption(page, note.getByRole('combobox', { name: 'Selected note', exact: true }), 1);
	await expect(note.getByRole('spinbutton', { name: 'Pitch (MIDI number)', exact: true })).toHaveValue('64');
});
