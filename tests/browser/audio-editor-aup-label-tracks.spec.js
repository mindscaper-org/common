/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, initSqlJs, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseFileAction, chooseNestedCommandAction, disableNativeSavePicker, downloadBytes } from './audio-editor-test-helpers.js';
import { audacityXmlAttribute, audacityXmlChildren, createAudacityXmlNode, decodeAudacityBinaryXml, encodeAudacityBinaryXml } from '../../src/common/editor/audacity-binary-xml.js';
import { decodeAudacitySampleBlock } from '../../src/common/editor/audacity-sample-block.js';
import { writeAup3Document } from '../../src/common/editor/aup3-database.ts';
import { prepareAudacitySerializedDatabase, readAup4Document, validateAup4Database } from '../../src/common/editor/aup4-database.js';
import { createAup3Fixture } from '../aup3-fixture.js';

test('exports separately named imported Audacity label tracks through File Export', async ({ page }) => {
	const SQL = await initSqlJs();
	const samples = [0.125, -0.5, 0.75];
	const labelTracks = [
		{ name: 'Dialogue cues', labels: [['Start line', .125, .2500078125], ['End line', .5, .5]] },
		{ name: 'Music cues', labels: [['Start music', .125, .5], ['Beat', .25, .25]] },
	];
	const source = new SQL.Database(await createAup3Fixture({ SQL, tracks: [{ name: 'Session audio', samples }] }));
	let bytes;
	try {
		const { dictionary, document } = readAup4Document(source);
		const { root } = decodeAudacityBinaryXml(dictionary, document);
		const tracks = labelTracks.map(({ name, labels }) => ({
			kind: 'node', node: createAudacityXmlNode('labeltrack', [
				{ kind: 'attribute', name: 'name', type: 'string', value: name },
				{ kind: 'attribute', name: 'numlabels', type: 'int', value: labels.length },
			], labels.map(([title, t, t1]) => ({ kind: 'node', node: createAudacityXmlNode('label', [
				{ kind: 'attribute', name: 'title', type: 'string', value: title },
				{ kind: 'attribute', name: 't', type: 'double', value: t },
				{ kind: 'attribute', name: 't1', type: 'double', value: t1 },
			]) }))),
		}));
		const waveIndex = root.content.findIndex(entry => entry.kind === 'node' && entry.node.name === 'wavetrack');
		root.content.splice(waveIndex, 0, tracks[0]);
		root.content.push(tracks[1]);
		writeAup3Document(source, encodeAudacityBinaryXml(root), { autosave: false });
		bytes = Buffer.from(source.export());
	} finally { source.close(); }
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const chooser = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await chooser).setFiles({ name: 'Cues.aup3', mimeType: 'application/x-audacity-project', buffer: bytes });
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened');
	const [download] = await Promise.all([
		page.waitForEvent('download'), chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export AUP4']),
	]);
	const exported = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(download)));
	try {
		const root = validateAup4Database(exported).document.root;
		expect(audacityXmlChildren(root).filter(node => node.name === 'wavetrack' || node.name === 'labeltrack')
			.map(node => audacityXmlAttribute(node, 'name'))).toEqual(['Dialogue cues', 'Session audio', 'Music cues']);
		expect(audacityXmlChildren(root, 'labeltrack').map(track => ({
			name: audacityXmlAttribute(track, 'name'),
			labels: audacityXmlChildren(track, 'label').map(label => ['title', 't', 't1'].map(key => audacityXmlAttribute(label, key))),
		}))).toEqual(labelTracks);
		const [[format, pcm]] = exported.exec('SELECT sampleformat, samples FROM sampleblocks')[0].values;
		expect(decodeAudacitySampleBlock(pcm, format)).toEqual(Float32Array.from(samples));
	} finally { exported.close(); await download.delete(); }
	const title = 'AUP4 Compatibility Report';
	await editor.getByRole('region', { name: title, exact: true }).getByRole('button', { name: 'View report', exact: true }).click();
	const report = page.getByRole('dialog', { name: title, exact: true });
	await expect(report).toBeVisible();
	await expect(report.getByText('Timeline annotation batch ID omitted', { exact: true })).toHaveCount(0);
});
