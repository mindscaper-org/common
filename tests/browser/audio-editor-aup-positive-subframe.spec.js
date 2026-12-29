/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, initSqlJs, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseFileAction, chooseNestedCommandAction, disableNativeSavePicker, downloadBytes } from './audio-editor-test-helpers.js';
import { audacityXmlAttribute, audacityXmlChildren } from '../../src/common/editor/audacity-binary-xml.js';
import { decodeAudacitySampleBlock } from '../../src/common/editor/audacity-sample-block.js';
import { prepareAudacitySerializedDatabase, validateAup4Database } from '../../src/common/editor/aup4-database.js';
import { createAup3Fixture } from '../aup3-fixture.js';
import { createFixtureArray } from '../helpers/generated-fixture-arrays.ts';

test('keeps an Audacity sub-frame cut in Project bin and exports its native timing and samples', async ({ page }) => {
	test.setTimeout(60_000);
	const SQL = await initSqlJs();
	const projectRate = 8_000;
	const trackRate = 48_000;
	const short = { name: 'Two native samples', offset: .25003125, samples: [.375, -.5] };
	const neighbor = { name: 'Neighboring audio', offset: .5, samples: createFixtureArray(60, frame => (frame % 8) / 8) };
	const expected = [short, neighbor];
	const bytes = await createAup3Fixture({ SQL, sampleRate: projectRate, tracks: [
		{ name: 'Original audio', rate: trackRate, clips: expected },
	] });
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const chooser = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await chooser).setFiles({
		name: 'Sub-frame cut.aup3', mimeType: 'application/x-audacity-project', buffer: Buffer.from(bytes),
	});
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened');
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor.getByRole('textbox', { name: `Rename Project bin item: ${short.name}`, exact: true })).toHaveValue(short.name);

	const [download] = await Promise.all([
		page.waitForEvent('download'),
		chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export AUP4']),
	]);
	const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(download)));
	try {
		const root = validateAup4Database(database).document.root;
		expect(audacityXmlAttribute(root, 'rate')).toBe(projectRate);
		const tracks = audacityXmlChildren(root, 'wavetrack');
		expect(tracks.map(track => audacityXmlAttribute(track, 'name'))).toEqual(['Original audio']);
		expect(audacityXmlAttribute(tracks[0], 'rate')).toBe(trackRate);
		const clips = audacityXmlChildren(tracks[0], 'waveclip');
		expect(clips.map(clip => audacityXmlAttribute(clip, 'name'))).toEqual(expected.map(clip => clip.name));
		for (const [index, original] of expected.entries()) {
			const clip = clips[index];
			expect(['offset', 'trimLeft', 'trimRight', 'clipStretchRatio'].map(key => audacityXmlAttribute(clip, key)))
				.toEqual([original.offset, 0, 0, 1]);
			const [sequence] = audacityXmlChildren(clip, 'sequence');
			expect(audacityXmlAttribute(sequence, 'numsamples')).toBe(original.samples.length);
			const [block] = audacityXmlChildren(sequence, 'waveblock');
			const [[format, pcm]] = database.exec('SELECT sampleformat, samples FROM sampleblocks WHERE blockid = ?', [audacityXmlAttribute(block, 'blockid')])[0].values;
			expect(decodeAudacitySampleBlock(pcm, format)).toEqual(Float32Array.from(original.samples));
		}
	} finally { database.close(); await download.delete(); }
});
