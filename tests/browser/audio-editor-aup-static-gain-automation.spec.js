/* SPDX-License-Identifier: AGPL-3.0-only */

import { expect, initSqlJs, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseFileAction, chooseNestedCommandAction, disableNativeSavePicker, downloadBytes, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { audacityXmlAttribute, audacityXmlAttributes, audacityXmlChildren } from '../../src/common/editor/audacity-binary-xml.js';
import { decodeAudacitySampleBlock } from '../../src/common/editor/audacity-sample-block.js';
import { validateAup3Database } from '../../src/common/editor/aup3-database.ts';
import { prepareAudacitySerializedDatabase, prepareAup4PortableExport } from '../../src/common/editor/aup4-database.js';
import { createAudioClip, createAudioSource, createAudioTrack } from '../../src/common/editor/project-media-factory.ts';
import { exportScapeProject } from '../../src/common/editor/scape-project.js';
import { createProjectStore } from '../../src/common/editor/storage.js';
import { createSoundscaperProject } from '../../src/soundscaper/editor-project.ts';
import { createFixtureSamples } from '../helpers/generated-fixture-arrays.ts';

for (const generation of ['AUP3', 'AUP4']) test(`exports an opened stereo gain lane as the native ${generation} fader`, async ({ page }) => {
	const sampleRate = 48_000;
	const frameCount = 4_096;
	const channels = [createFixtureSamples(frameCount, frame => (frame % 23 + 3) / 64),
		createFixtureSamples(frameCount, frame => (frame % 31 - 17) / 64)];
	const source = createAudioSource({ id: 'voice', name: 'Dialogue.wav', sampleRate, channelCount: 2, frameCount });
	const clip = createAudioClip({ id: 'phrase', title: 'Phrase', sourceId: source.id, durationFrames: frameCount, sourceDurationFrames: frameCount, gain: .5 });
	const track = createAudioTrack({ id: 'dialogue', name: 'Dialogue', gain: .75, clipIds: [clip.id] });
	const points = generation === 'AUP3' ? [{ id: 'level', position: 0, value: .25 }]
		: [{ id: 'level', position: 512, value: .25 }, { id: 'end', position: 3072, value: .25 }];
	const segments = generation === 'AUP3' ? [] : [{ kind: 'linear' }];
	const project = createSoundscaperProject({ id: 'browser-aup-static-fader', sampleRate, sources: [source], clips: [clip], tracks: [track],
		automationLanes: [{ id: 'constant-level', address: { kind: 'strip', strip: { kind: 'track', id: track.id }, parameterId: 'gain' },
			timebase: 'absolute-samples', points, segments }] });
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: crypto.randomUUID() });
	let archive;
	try {
		const writer = await store.beginSourceWrite(source.storageKey, source);
		await writer.write(channels);
		await writer.commit();
		archive = (await exportScapeProject(project, store)).blob;
	} finally { await store.close(); }
	const SQL = await initSqlJs();
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
	const choosing = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await choosing).setFiles({ name: 'Dialogue.sscape', mimeType: 'application/zip', buffer: Buffer.from(await archive.arrayBuffer()) });
	await expect(editor).toHaveAttribute('data-project-id', project.id);
	await waitForProjectActivation(editor);
	const saving = page.waitForEvent('download');
	await chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation}`]);
	const download = await saving;
	const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(download)));
	try {
		const { document } = (generation === 'AUP3' ? validateAup3Database : prepareAup4PortableExport)(database);
		const tracks = audacityXmlChildren(document.root, 'wavetrack');
		expect(tracks.map(node => audacityXmlAttributes(node, 'gain').at(-1)?.value)).toEqual([.25, .25]);
		for (const [channel, node] of tracks.entries()) {
			const [wave] = audacityXmlChildren(node, 'waveclip');
			const [sequence] = audacityXmlChildren(wave, 'sequence');
			const [block] = audacityXmlChildren(sequence, 'waveblock');
			const [[format, pcm]] = database.exec('SELECT sampleformat, samples FROM sampleblocks WHERE blockid = ?', [audacityXmlAttribute(block, 'blockid')])[0].values;
			expect(decodeAudacitySampleBlock(pcm, format)).toEqual(channels[channel]);
			const [envelope] = audacityXmlChildren(wave, 'envelope');
			const [attenuation] = audacityXmlChildren(envelope, 'controlpoint');
			expect(audacityXmlAttribute(attenuation, 'val')).toBe(.5);
		}
	} finally { database.close(); await download.delete(); }
	const title = `${generation} Compatibility Report`;
	await editor.getByRole('region', { name: title, exact: true }).getByRole('button', { name: 'View report', exact: true }).click();
	const report = page.getByRole('dialog', { name: title, exact: true });
	await expect(report.getByText('Track fader gain converted', { exact: true })).toBeVisible();
	await expect(report.getByText('Automation lanes were omitted; supported clip and track envelopes were exported.', { exact: true })).toHaveCount(0);
});
