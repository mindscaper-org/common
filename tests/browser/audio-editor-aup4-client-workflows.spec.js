/* SPDX-License-Identifier: AGPL-3.0-only */

import { fixtureSha256 } from '../helpers/fixture-sha256.ts';
import {
	aup4NativeRichFixture,
	createWavFixture,
	expect,
	initSqlJs,
	test,
	writeAup4Document,
} from './audio-editor-test-fixtures.js';
import {
	addRackEffect,
	bootEditor,
	chooseFileAction,
	chooseNestedCommandAction,
	clipByName,
	closeAup4CompatibilityReport,
	closeClipProperties,
	collectClientErrors,
	disableNativeSavePicker,
	downloadBytes,
	importFiles,
	openClipProperties,
	trackNameText,
} from './audio-editor-test-helpers.js';
import { audacityXmlAttribute, audacityXmlAttributes, audacityXmlChildren, createAudacityXmlNode, decodeAudacityBinaryXml, encodeAudacityBinaryXml } from '../../src/common/editor/audacity-binary-xml.js';
import { decodeAudacitySampleBlock } from '../../src/common/editor/audacity-sample-block.js';
import { validateAup3Database, writeAup3Document } from '../../src/common/editor/aup3-database.ts';
import { AUP3_USER_VERSION } from '../../src/common/editor/aup3-profile.ts';
import {
	prepareAudacitySerializedDatabase,
	readAup4Document,
	upgradeAudacityProjectDatabase,
	validateAup4Database,
} from '../../src/common/editor/aup4-database.js';
import { AUP4_USER_VERSION } from '../../src/common/editor/aup4-profile.js';
import { scheduleClipGain } from '../../src/common/editor/engine/clip-gain.ts';
import { embedSoundscaperNativePluginStatesInAup4 } from '../../src/soundscaper/editor-native-plugin-state-aup4.ts';
import { createSoundscaperProject } from '../../src/soundscaper/editor-project.ts';
import { createAup3Fixture } from '../aup3-fixture.js';
import { audacity41NativeFixture } from '../fixtures/aup4-audacity-41-native.ts';
import { setClipTimeFrames } from './audio-editor-clip-timing-test-helpers.js';
import { createFixtureArray, createFixtureSamples } from '../helpers/generated-fixture-arrays.ts';

test.describe('Audacity project worker client workflows', () => {
	test('opens an AUP4 saved by Audacity 4.1 Beta 1 from File', async ({ page }) => {
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const choosing = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await choosing).setFiles({ name: 'Audacity 4.1.aup4',
			mimeType: 'application/x-audacity-project', buffer: Buffer.from(audacity41NativeFixture()) });
		await expect(editor.getByRole('status', { name: /Audacity project opened/ })).toBeVisible();
		await expect(trackNameText(editor)).toContainText('Soundscaper stereo');
		await expect(clipByName(editor, 'Pitched stereo clip')).toBeVisible();
	});

	test('exports a clip Invert effect at unity gain without fades in both Audacity project formats', async ({ page }) => {
		test.setTimeout(60_000);
		const source = createWavFixture({ name: 'Clip polarity.wav', frequency: 750, duration: .1, channelCount: 1 });
		const pulse = [8192, 0, -16384, 4096];
		source.buffer.fill(0, 44);
		for (const [index, sample] of pulse.entries()) source.buffer.writeInt16LE(sample, 44 + 2 * index);
		const expected = createFixtureSamples((source.buffer.length - 44) / 2, index => -(pulse[index] ?? 0) / 32_768);
		const SQL = await initSqlJs();
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		await importFiles(editor, [source]);
		const properties = await openClipProperties(page, editor, editor.locator('[data-clip-id]').first());
		await setClipTimeFrames(properties, 'fadeInFrame', 0);
		await setClipTimeFrames(properties, 'fadeOutFrame', 0);
		await properties.getByText('Effects', { exact: true }).click();
		await addRackEffect(page, properties, 'track', 'Invert');
		await expect(properties.getByRole('group', { name: 'Invert', exact: true })).toBeVisible();
		await closeClipProperties(properties);

		for (const [generation, validate] of [['AUP3', validateAup3Database], ['AUP4', validateAup4Database]]) {
			const download = page.waitForEvent('download');
			await chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation}`]);
			const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(await download)));
			try {
				const validation = validate(database);
				expect(validation.references.distinctSampleBlockCount).toBe(1);
				expect(validation.userVersion).toBe(generation === 'AUP4' ? AUP4_USER_VERSION : AUP3_USER_VERSION);
				const [[format, pcm]] = database.exec('SELECT sampleformat, samples FROM sampleblocks')[0].values;
				const actual = decodeAudacitySampleBlock(pcm, format);
				expect(actual.slice(0, pulse.length)).toEqual(expected.slice(0, pulse.length));
				expect(actual).toHaveLength(expected.length);
				expect(actual.every((sample, index) => Object.is(sample, expected[index]))).toBe(true);
			} finally { database.close(); }
		}
	});

	test('exports a clip Invert with default WAV import fades in both Audacity project formats', async ({ page }) => {
		test.setTimeout(60_000);
		const sampleRate = 48_000;
		const source = createWavFixture({ name: 'Faded clip polarity.wav', frequency: 750, duration: .1, channelCount: 1 });
		const frames = (source.buffer.length - 44) / 2;
		const pattern = [8192, 0, -16384, 4096, -8192, 0];
		const input = createFixtureArray(frames, frame => pattern[frame % pattern.length] / 32_768);
		for (const [frame, sample] of input.entries()) source.buffer.writeInt16LE(sample * 32_768, 44 + 2 * frame);
		const SQL = await initSqlJs();
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		await importFiles(editor, [source]);
		const properties = await openClipProperties(page, editor, editor.locator('[data-clip-id]').first());
		await properties.getByText('Effects', { exact: true }).click();
		await addRackEffect(page, properties, 'track', 'Invert');
		await expect(properties.getByRole('group', { name: 'Invert', exact: true })).toBeVisible();
		await closeClipProperties(properties);

		const events = [[], [], []];
		const params = events.map(list => ({
			setValueAtTime(value, time) { list.push(['setValueAtTime', value, time]); },
			linearRampToValueAtTime(value, time) { list.push(['linearRampToValueAtTime', value, time]); },
		}));
		scheduleClipGain(...params, { durationFrames: frames, fadeInFrames: 96, fadeOutFrames: 96, fadeInShape: 1, fadeOutShape: 1 },
			0, frames, frames, 0, sampleRate);
		// Render the whole clip reference in the browser so the export's two windows
		// must reproduce the real scheduled fade ramps, including Float32 rounding.
		const expected = await page.evaluate(async ({ events, input, sampleRate }) => {
			const context = new OfflineAudioContext(1, input.length, sampleRate);
			const source = context.createBufferSource();
			const buffer = context.createBuffer(1, input.length, sampleRate);
			buffer.getChannelData(0).set(input);
			source.buffer = buffer;
			const end = events.reduce((upstream, list) => {
				const gain = context.createGain();
				upstream.connect(gain);
				for (const [method, value, time] of list) gain.gain[method](value, time);
				return gain;
			}, source);
			end.connect(context.destination);
			source.start();
			return Array.from((await context.startRendering()).getChannelData(0), sample => -(sample || 0));
		}, { events, input, sampleRate });
		for (const [generation, validate] of [['AUP3', validateAup3Database], ['AUP4', validateAup4Database]]) {
			const download = page.waitForEvent('download');
			await chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation}`]);
			const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(await download)));
			try {
				expect(validate(database).references.distinctSampleBlockCount).toBe(1);
				const [[format, pcm]] = database.exec('SELECT sampleformat, samples FROM sampleblocks')[0].values;
				const actual = decodeAudacitySampleBlock(pcm, format);
				expect(actual).toEqual(Float32Array.from(expected));
			} finally { database.close(); }
			const title = `${generation} Compatibility Report`;
			await editor.getByRole('region', { name: title, exact: true }).getByRole('button', { name: 'View report', exact: true }).click();
			const report = page.getByRole('dialog', { name: title, exact: true });
			await expect(report.getByText('Clip Invert applied to exported audio', { exact: true })).toBeVisible();
			await expect(report.getByText('Clip fades baked into exported audio and no longer editable in this copy', { exact: true })).toBeVisible();
			await closeAup4CompatibilityReport(report);
		}
	});

	test('exports original imported label text and renamed labels through AUP3 and AUP4', async ({ page }) => {
		test.setTimeout(60_000);
		const original = '\uFEFF  Speaker\nchanges\there 🎤  ';
		const SQL = await initSqlJs();
		const source = new SQL.Database(await createAup3Fixture({ SQL }));
		let bytes;
		try {
			const { dictionary, document } = readAup4Document(source);
			const { root } = decodeAudacityBinaryXml(dictionary, document);
			const labels = [[original, 0.25, 0.5], ['  Old\ttitle  ', 0.625, 0.625]].map(([title, start, end]) => ({
				kind: 'node', node: createAudacityXmlNode('label', [
					{ kind: 'attribute', name: 'title', type: 'string', value: title },
					{ kind: 'attribute', name: 't', type: 'double', value: start },
					{ kind: 'attribute', name: 't1', type: 'double', value: end },
				]),
			}));
			root.content.push({ kind: 'node', node: createAudacityXmlNode('labeltrack', [], labels) });
			writeAup3Document(source, encodeAudacityBinaryXml(root), { autosave: false });
			bytes = Buffer.from(source.export());
		} finally { source.close(); }

		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const chooser = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await chooser).setFiles({ name: 'Interview.aup3', mimeType: 'application/x-audacity-project', buffer: bytes });
		await expect(editor.getByRole('status', { name: /Audacity project opened/ })).toBeVisible();
		await chooseNestedCommandAction(page, editor, 'Window', ['Markers']);
		const markers = editor.getByRole('region', { name: 'Markers', exact: true });
		await expect(markers.getByRole('button', { name: /Speaker changes here/u })).toBeVisible();
		await markers.getByRole('button', { name: /Old title/u }).press('Enter');
		const name = markers.getByRole('group', { name: 'Edit marker', exact: true }).getByRole('textbox', { name: 'Name', exact: true });
		await name.fill('New title');
		await name.press('Enter');
		await expect(markers.getByRole('button', { name: /New title/u })).toBeVisible();

		for (const [generation, validate] of [['AUP3', validateAup3Database], ['AUP4', validateAup4Database]]) {
			const [download] = await Promise.all([
				page.waitForEvent('download'),
				chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation}`]),
			]);
			const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(download)));
			try {
				const root = validate(database).document.root;
				const [track] = audacityXmlChildren(root, 'labeltrack');
				expect(audacityXmlChildren(track, 'label').map(label => [
					audacityXmlAttribute(label, 'title'), audacityXmlAttribute(label, 't'), audacityXmlAttribute(label, 't1'),
				])).toEqual([[original, 0.25, 0.5], ['New title', 0.625, 0.625]]);
			} finally { database.close(); }
		}
	});

	test('opens an empty Audacity track with a high fader and re-exports its gain in both formats', async ({ page }) => {
		test.setTimeout(60_000);
		const samples = [0.25, -0.5, 0.75];
		const SQL = await initSqlJs();
		const bytes = await createAup3Fixture({ SQL, tracks: [
			{ name: 'Playable audio', samples }, { name: 'Empty with high fader', gain: 5 },
		] });
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const chooser = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await chooser).setFiles({ name: 'Empty fader.aup3', mimeType: 'application/x-audacity-project', buffer: Buffer.from(bytes) });
		await expect(editor.getByRole('status', { name: /Audacity project opened/ })).toBeVisible();
		await expect(trackNameText(editor)).toHaveText(['Playable audio', 'Empty with high fader']);
		await editor.getByRole('region', { name: 'AUP3 Compatibility Report', exact: true })
			.getByRole('button', { name: 'View report', exact: true }).click();
		const report = page.getByRole('dialog', { name: 'AUP3 Compatibility Report', exact: true });
		await expect(report.getByText('Track fader gain converted', { exact: true })).toBeVisible();
		await closeAup4CompatibilityReport(report);

		for (const [generation, validate] of [['AUP3', validateAup3Database], ['AUP4', validateAup4Database]]) {
			const [download] = await Promise.all([
				page.waitForEvent('download'),
				chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation}`]),
			]);
			const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(download)));
			try {
				const validation = validate(database);
				const [playable, empty] = audacityXmlChildren(validation.document.root, 'wavetrack');
				expect(audacityXmlAttributes(playable, 'gain').at(-1)?.value).toBe(1);
				expect(audacityXmlAttributes(empty, 'gain').at(-1)?.value).toBe(5);
				expect(audacityXmlChildren(empty, 'waveclip')).toHaveLength(0);
				expect(validation.references.distinctSampleBlockCount).toBe(1);
				const [[format, pcm]] = database.exec('SELECT sampleformat, samples FROM sampleblocks')[0].values;
				expect(decodeAudacitySampleBlock(pcm, format)).toEqual(Float32Array.from(samples));
			} finally { database.close(); }
		}
	});

	test('round-trips an independently trimmed Audacity channel through both native exports', async ({ page }) => {
		test.setTimeout(60_000);
		const left = [0.125, 0.25, 0.375, 0.5, 0.625, 0.75];
		const right = left.map(sample => -sample);
		const SQL = await initSqlJs();
		const bytes = await createAup3Fixture({ SQL, tracks: [
			{ name: 'Channel edit', channel: 0, linked: true, pan: -1, clips: [{ samples: left }] },
			{ name: 'Channel edit', channel: 1, pan: 1, clips: [{ samples: right, trimRight: 2 / 48_000 }] },
		] });
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const chooser = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await chooser).setFiles({ name: 'Channel edit.aup3', mimeType: 'application/x-audacity-project', buffer: Buffer.from(bytes) });
		await expect(editor.getByRole('status', { name: /Audacity project opened/ })).toBeVisible();
		await expect(trackNameText(editor)).toHaveText(['Channel edit', 'Channel edit']);
		await expect(editor).toHaveAttribute('data-clip-count', '2');
		await editor.getByRole('region', { name: 'AUP3 Compatibility Report', exact: true })
			.getByRole('button', { name: 'View report', exact: true }).click();
		const report = page.getByRole('dialog', { name: 'AUP3 Compatibility Report', exact: true });
		const item = report.getByRole('listitem').filter({ hasText: 'Linked channel layout converted' });
		await item.getByText('Original diagnostic', { exact: true }).click();
		await expect(item.locator('details[open]')).toContainText('Linked channels had independent clip edits and were imported as separate tracks.');
		await closeAup4CompatibilityReport(report);

		for (const [generation, validate] of [['AUP3', validateAup3Database], ['AUP4', validateAup4Database]]) {
			const [download] = await Promise.all([
				page.waitForEvent('download'),
				chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation}`]),
			]);
			const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(download)));
			try {
				const tracks = audacityXmlChildren(validate(database).document.root, 'wavetrack');
				expect(tracks.map(track => audacityXmlAttribute(track, 'linked'))).toEqual([0, 0]);
				expect(tracks.map(track => audacityXmlAttribute(track, 'pan'))).toEqual([-1, 1]);
				for (const [index, track] of tracks.entries()) {
					const [clip] = audacityXmlChildren(track, 'waveclip');
					expect(audacityXmlAttribute(clip, 'trimRight')).toBeCloseTo(index * 2 / 48_000, 10);
					const [sequence] = audacityXmlChildren(clip, 'sequence');
					const [block] = audacityXmlChildren(sequence, 'waveblock');
					const [[format, pcm]] = database.exec('SELECT sampleformat, samples FROM sampleblocks WHERE blockid = ?', [audacityXmlAttribute(block, 'blockid')])[0].values;
					expect(decodeAudacitySampleBlock(pcm, format)).toEqual(Float32Array.from(index === 0 ? left : right));
				}
			} finally { database.close(); }
		}
	});

	test('opens streamed AUP4 audio with opaque binary state and exports through the File menu', async ({ page }) => {
		test.setTimeout(90_000);
		await installAup4BrowserProbe(page);
		const errors = collectClientErrors(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });

		const chooser = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await chooser).setFiles({
			name: 'worker-client-round-trip.aup4',
			mimeType: 'application/x-audacity-project',
			buffer: await aup4FixtureWithOpaqueBinary(),
		});
		await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
		await expect(editor).toHaveAttribute('data-track-count', '2');
		await expect(editor).toHaveAttribute('data-clip-count', '5');
		await expect(trackNameText(editor)).toHaveCount(2);
		await expect.poll(() => requestTypes(page)).toContain('delete');

		const opened = await requestLog(page);
		expect(opened.slice(0, 3).map(({ type }) => type)).toEqual([
			'initialize', 'open-file', 'plan-import',
		]);
		expect(opened.filter(({ type }) => type === 'read-import-chunk').length).toBeGreaterThan(0);
		expect(opened.at(-1)?.type).toBe('delete');

		await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export AUP4']);
		await expect.poll(() => page.evaluate(() => globalThis.__aup4BrowserProbe.closeCalls)).toBe(1);
		await expect(editor.locator('[data-status]')).toContainText('Audacity interchange file exported.', { timeout: 30_000 });

		const completed = await requestLog(page);
		const exportStart = completed.findIndex(({ type }) => type === 'create');
		expect(exportStart).toBeGreaterThan(opened.length - 1);
		const exported = completed.slice(exportStart);
		for (const type of [
			'create', 'begin-snapshot', 'append-snapshot-source', 'finalize-snapshot', 'commit', 'export', 'delete',
		]) {
			expect(exported.map((entry) => entry.type)).toContain(type);
		}
		expect(exported.filter(({ type }) => type === 'append-snapshot-source'))
			.toEqual(expect.arrayContaining([expect.objectContaining({ transferCount: expect.any(Number) })]));
		expect(exported.filter(({ type }) => type === 'append-snapshot-source')
			.every(({ transferCount }) => transferCount > 0)).toBe(true);
		expect(exported.at(-1)?.type).toBe('delete');

		const publication = await page.evaluate(() => ({
			pickerOptions: globalThis.__aup4BrowserProbe.pickerOptions,
			writes: globalThis.__aup4BrowserProbe.writes,
			abortCalls: globalThis.__aup4BrowserProbe.abortCalls,
		}));
		expect(publication.pickerOptions).toHaveLength(1);
		expect(publication.pickerOptions[0]).toMatchObject({
			suggestedName: expect.stringMatching(/\.aup4$/iu),
			accept: { 'application/x-audacity-project': ['.aup4'] },
		});
		expect(publication.writes).toEqual([
			expect.objectContaining({ size: expect.any(Number), signature: 'SQLite format 3' }),
		]);
		expect(publication.writes[0].size).toBeGreaterThan(0);
		expect(publication.abortCalls).toBe(0);
		expect(errors).toEqual([]);
	});

	test('opens and saves Audacity audio when opaque binary state exceeds the persistence limit', async ({ page }) => {
		test.setTimeout(90_000);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const chooser = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await chooser).setFiles({
			name: 'large-state.aup4', mimeType: 'application/x-audacity-project',
			buffer: await aup4FixtureWithOpaqueBinary(4 * 1024 * 1024 + 1),
		});
		await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 60_000 });
		await expect(editor.getByRole('region', { name: 'AUP4 Compatibility Report', exact: true })).toContainText('1 omitted');
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
		await page.reload();
		await expect(editor.getByRole('tab', { name: 'large-state', exact: true })).toHaveAttribute('aria-selected', 'true');
		await expect(editor).toHaveAttribute('data-clip-count', '5');
	});

	test('reports a corrupt AUP4 worker response and recovers through another File Open', async ({ page }) => {
		test.setTimeout(60_000);
		await page.setViewportSize({ width: 390, height: 844 });
		await installAup4BrowserProbe(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const originalProject = await editor.getAttribute('data-project-id');

		const brokenChooser = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await brokenChooser).setFiles({
			name: 'corrupt-worker-project.aup4',
			mimeType: 'application/x-audacity-project',
			buffer: Buffer.from('This is not a SQLite project.'),
		});
		const errorToast = editor.locator('[data-editor-toast="workspace-error"]');
		await expect(errorToast).toBeVisible({ timeout: 30_000 });
		await expect(errorToast.locator('.toast')).toHaveClass(/toast--error/);
		await expect(errorToast.locator('.toast__description')).toContainText('Audacity project');
		await expect(editor).toHaveAttribute('data-project-id', originalProject);
		await expect.poll(() => responseLog(page)).toEqual(expect.arrayContaining([
			expect.objectContaining({ requestType: 'open-file', kind: 'error', code: 'INVALID_DATABASE' }),
		]));

		const retryChooser = page.waitForEvent('filechooser');
		await chooseFileAction(page, editor, 'Open');
		await (await retryChooser).setFiles({
			name: 'recovered-worker-project.aup4',
			mimeType: 'application/x-audacity-project',
			buffer: Buffer.from(aup4NativeRichFixture()),
		});
		await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
		await expect(errorToast).toHaveCount(0);
		await expect(editor).toHaveAttribute('data-track-count', '2');
		await expect(editor).toHaveAttribute('data-clip-count', '5');
		await expect.poll(() => requestTypes(page).then((types) => (
			types.filter((type) => type === 'delete').length
		))).toBe(2);

		const requests = await requestTypes(page);
		expect(requests.filter((type) => type === 'initialize')).toHaveLength(1);
		expect(requests.filter((type) => type === 'open-file')).toHaveLength(2);
		expect(requests.filter((type) => type === 'plan-import')).toHaveLength(1);
		expect(requests.filter((type) => type === 'read-import-chunk').length).toBeGreaterThan(0);
	});

	for (const [generation, version, clipCount] of [['aup3', AUP3_USER_VERSION, 1], ['aup4', AUP4_USER_VERSION, 5]]) {
		const format = generation.toUpperCase();
		test(`opens ${generation} with an unreadable inactive snapshot and downloads with a blocked picker`, async ({ page }) => {
			test.setTimeout(60_000);
			await installAup4BrowserProbe(page);
			const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
			const chooser = page.waitForEvent('filechooser');
			await chooseFileAction(page, editor, 'Open');
			await (await chooser).setFiles({
				name: `inactive-snapshot.${generation}`,
				mimeType: 'application/x-audacity-project',
				buffer: await fixtureWithUnreadableInactiveSnapshot(generation),
			});
			await expect(editor.getByRole('status', { name: /Audacity project opened/ })).toHaveAccessibleName(/Skipped 1 unreadable saved Audacity snapshot\./u, { timeout: 30_000 });
			await expect(editor).toHaveAttribute('data-clip-count', String(clipCount));
			await expect(editor.getByRole('region', { name: `${format} Compatibility Report`, exact: true })).toContainText('1 omitted');
			expect((await requestTypes(page)).filter((type) => type === 'open-file')).toHaveLength(1);

			await page.evaluate(() => { globalThis.__aup4BrowserProbe.blockPicker = true; });
			const [download] = await Promise.all([
				page.waitForEvent('download', { timeout: 20_000 }),
				chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${format}`]),
			]);
			expect(download.suggestedFilename()).toBe(`inactive-snapshot.${generation}`);
			const bytes = await downloadBytes(download);
			expect(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(60)).toBe(version);
			await expect(editor.locator('[data-editor-toast="workspace-error"]')).toHaveCount(0);
		});
	}

	for (const generation of ['aup3', 'aup4']) {
		test(`downloads ${generation} audio when the selected writer cannot open`, async ({ page }) => {
			await installAup4BrowserProbe(page);
			const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
			const samples = [0.25, -0.5, 0.75];
			const chooser = page.waitForEvent('filechooser');
			await chooseFileAction(page, editor, 'Open');
			await (await chooser).setFiles({
				name: 'saved-audio.aup3',
				mimeType: 'application/x-audacity-project',
				buffer: Buffer.from(await createAup3Fixture({ tracks: [{ name: 'Audio', samples }] })),
			});
			await expect(editor.getByRole('status', { name: /Audacity project opened/ })).toBeVisible();
			await page.evaluate(() => { globalThis.__aup4BrowserProbe.denyWriter = true; });
			const [download] = await Promise.all([
				page.waitForEvent('download'),
				chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation.toUpperCase()}`]),
			]);
			expect(download.suggestedFilename().endsWith(`.${generation}`)).toBe(true);
			const SQL = await initSqlJs();
			const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(download)));
			try {
				const validate = generation === 'aup3' ? validateAup3Database : validateAup4Database;
				expect(validate(database).references.distinctSampleBlockCount).toBe(1);
				const [[format, pcm]] = database.exec('SELECT sampleformat, samples FROM sampleblocks')[0].values;
				expect(decodeAudacitySampleBlock(pcm, format)).toEqual(Float32Array.from(samples));
			} finally { database.close(); }
			const status = generation === 'aup3' ? 'Audacity 3 project exported.' : 'Audacity interchange file exported.';
			await expect(editor.getByRole('status', { name: status })).toBeVisible();
		});

		test(`exports ${generation} audio when the temporary database refuses writes`, async ({ page, browserName }) => {
			test.skip(browserName !== 'chromium', 'This case injects a fault into the Chromium OPFS worker.');
			await installAup4BrowserProbe(page);
			await page.route(/\/assets\/aup4-worker-[^/?]+\.js(?:\?.*)?$/u, async (route) => {
				const response = await route.fetch();
				const prelude = `
					let creatingExport = false;
					addEventListener('message', ({ data }) => { if (data.type === 'create') creatingExport = true; });
					const originalWrite = FileSystemSyncAccessHandle.prototype.write;
					FileSystemSyncAccessHandle.prototype.write = function (bytes, options) {
						if (creatingExport && bytes.length >= 100 && new TextDecoder().decode(bytes.subarray(0, 15)) === 'SQLite format 3') {
							postMessage({ testAudacityExportStorageRefused: true });
							throw new DOMException('Injected Audacity export staging failure.', 'QuotaExceededError');
						}
						return originalWrite.call(this, bytes, options);
					};`;
				return route.fulfill({ response, body: `${prelude}\n${await response.text()}` });
			});
			const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
			const samples = [0.25, -0.5, 0.75];
			const chooser = page.waitForEvent('filechooser');
			await chooseFileAction(page, editor, 'Open');
			await (await chooser).setFiles({ name: 'temporary-export.aup3', mimeType: 'application/x-audacity-project',
				buffer: Buffer.from(await createAup3Fixture({ tracks: [{ name: 'Audio', samples }] })) });
			await expect(editor.locator('[data-status]')).toContainText('Audacity project opened');
			await page.evaluate(() => { globalThis.__aup4BrowserProbe.blockPicker = true; });
			const [download] = await Promise.all([
				page.waitForEvent('download', { timeout: 12_000 }),
				chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation.toUpperCase()}`]),
				expect.poll(() => page.evaluate(() => globalThis.__aup4BrowserProbe.refusedExportStorage)).toBe(true),
			]);
			const SQL = await initSqlJs();
			const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(download)));
			try {
				const validate = generation === 'aup3' ? validateAup3Database : validateAup4Database;
				expect(validate(database).references.distinctSampleBlockCount).toBe(1);
				const [[format, pcm]] = database.exec('SELECT sampleformat, samples FROM sampleblocks')[0].values;
				expect(decodeAudacitySampleBlock(pcm, format)).toEqual(Float32Array.from(samples));
			} finally { database.close(); }
		});

		test(`round-trips ${generation} audio with unreadable waveform preview data`, async ({ page }) => {
			test.setTimeout(60_000);
			await installAup4BrowserProbe(page);
			const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
			const samples = [0.25, -0.5, 0.75, 0];
			const chooser = page.waitForEvent('filechooser');
			await chooseFileAction(page, editor, 'Open');
			await (await chooser).setFiles({
				name: `unreadable-previews.${generation}`,
				mimeType: 'application/x-audacity-project',
				buffer: await fixtureWithUnreadablePreviews(generation, samples),
			});
			await expect(editor.getByRole('status', { name: /Audacity project opened/ })).toBeVisible({ timeout: 30_000 });
			await expect(editor).toHaveAttribute('data-clip-count', '1');
			expect((await requestTypes(page)).filter((type) => type === 'open-file')).toHaveLength(1);

			await page.evaluate(() => {
				Object.defineProperty(globalThis, 'showSaveFilePicker', { configurable: true, value: undefined });
			});
			const [download] = await Promise.all([
				page.waitForEvent('download', { timeout: 20_000 }),
				chooseNestedCommandAction(page, editor, 'File', ['Export other', `Export ${generation.toUpperCase()}`]),
			]);
			const SQL = await initSqlJs();
			const database = new SQL.Database(prepareAudacitySerializedDatabase(await downloadBytes(download)));
			try {
				const validate = generation === 'aup3' ? validateAup3Database : validateAup4Database;
				expect(validate(database).references.distinctSampleBlockCount).toBe(1);
				const [[format, pcm]] = database.exec('SELECT sampleformat, samples FROM sampleblocks')[0].values;
				expect(decodeAudacitySampleBlock(pcm, format)).toEqual(Float32Array.from(samples));
			} finally {
				database.close();
			}
		});
	}

	test('cancels before staging, cleans up a failed publication, and permits export retry', async ({ page }) => {
		test.setTimeout(60_000);
		await installAup4BrowserProbe(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const status = editor.locator('[data-status]');
		const errorToast = editor.locator('[data-editor-toast="workspace-error"]');

		await page.evaluate(() => { globalThis.__aup4BrowserProbe.cancelPicker = true; });
		await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export AUP4']);
		await expect.poll(() => page.evaluate(() => globalThis.__aup4BrowserProbe.pickerOptions.length)).toBe(1);
		expect(await requestLog(page)).toEqual([]);

		await page.evaluate(() => {
			globalThis.__aup4BrowserProbe.cancelPicker = false;
			globalThis.__aup4BrowserProbe.failWrite = true;
		});
		await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export AUP4']);
		await expect(errorToast).toBeVisible({ timeout: 30_000 });
		await expect(errorToast.locator('.toast')).toHaveClass(/toast--error/);
		await expect(errorToast.locator('.toast__description')).not.toBeEmpty();
		await expect.poll(() => page.evaluate(() => globalThis.__aup4BrowserProbe.abortCalls)).toBe(1);
		await expect.poll(() => requestTypes(page).then((types) => (
			types.filter((type) => type === 'delete').length
		))).toBe(1);

		await page.evaluate(() => { globalThis.__aup4BrowserProbe.failWrite = false; });
		await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export AUP4']);
		await expect(status).toContainText('Audacity interchange file exported.', { timeout: 30_000 });
		await expect(errorToast).toHaveCount(0);
		await expect.poll(() => page.evaluate(() => globalThis.__aup4BrowserProbe.closeCalls)).toBe(1);
		await expect.poll(() => requestTypes(page).then((types) => (
			types.filter((type) => type === 'delete').length
		))).toBe(2);

		const requests = await requestTypes(page);
		expect(requests.filter((type) => type === 'initialize')).toHaveLength(1);
		expect(requests.filter((type) => type === 'create')).toHaveLength(2);
		expect(requests.filter((type) => type === 'begin-snapshot')).toHaveLength(2);
		expect(requests.filter((type) => type === 'append-snapshot-source')).toHaveLength(0);
		expect(requests.filter((type) => type === 'export')).toHaveLength(2);
		expect(await page.evaluate(() => globalThis.__aup4BrowserProbe.pickerOptions)).toHaveLength(3);
	});
});

async function fixtureWithUnreadablePreviews(generation, samples) {
	const SQL = await initSqlJs();
	const database = new SQL.Database(await createAup3Fixture({ SQL, tracks: [{ name: 'Audio', samples }] }));
	try {
		if (generation === 'aup4') upgradeAudacityProjectDatabase(database);
		database.run("UPDATE sampleblocks SET summin = 'unreadable', summary256 = x'00'");
		return Buffer.from(database.export());
	} finally {
		database.close();
	}
}

async function fixtureWithUnreadableInactiveSnapshot(generation) {
	const SQL = await initSqlJs();
	const bytes = generation === 'aup3' ? await createAup3Fixture({ SQL, autosave: true }) : aup4NativeRichFixture();
	const database = new SQL.Database(bytes);
	try {
		if (generation === 'aup3') database.run('UPDATE project SET doc = substr(doc, 1, length(doc) - 1)');
		else database.run(`
			INSERT INTO project_history(saved_at, dict, doc)
			SELECT 0, dict, substr(doc, 1, length(doc) - 1) FROM project WHERE id = 1
		`);
		return Buffer.from(database.export());
	} finally {
		database.close();
	}
}

async function aup4FixtureWithOpaqueBinary(length = 4) {
	const SQL = await initSqlJs();
	const database = new SQL.Database(aup4NativeRichFixture());
	try {
		const { dictionary, document } = readAup4Document(database);
		const { root } = decodeAudacityBinaryXml(dictionary, document);
		const value = new Uint8Array(length);
		value.set([0, 1, 128, 255]);
		root.content.push({ kind: 'blob', name: 'opaque-state', value }, await nativePluginStateFixture());
		writeAup4Document(database, encodeAudacityBinaryXml(root), { autosave: false, now: 0 });
		return Buffer.from(database.export());
	} finally {
		database.close();
	}
}

async function nativePluginStateFixture() {
	const bytes = Uint8Array.of(1, 7, 128, 255);
	const sha256 = fixtureSha256(bytes);
	const project = createSoundscaperProject({ nativePluginStates: [{
		instanceId: 'test-insert', format: 'vst3', stablePluginId: 'com.example.test', binarySha256: 'ab'.repeat(32),
		stateBody: { kind: 'native-plugin-state', bodyId: `native-plugin-state:${sha256}`, byteLength: bytes.byteLength, sha256 },
		enabled: true, bypassed: false, continuity: 'live', latencySamples: 0,
	}] });
	const carrier = await embedSoundscaperNativePluginStatesInAup4(project, { loadNativePluginStateBody: () => bytes });
	return carrier.opaqueExtensions.aup4UnknownNodes[0];
}

async function installAup4BrowserProbe(page) {
	await page.addInitScript(() => {
		const state = {
			abortCalls: 0,
			blockPicker: false,
			cancelPicker: false,
			closeCalls: 0,
			denyWriter: false,
			failWrite: false,
			pickerOptions: [],
			refusedExportStorage: false,
			requestById: {},
			requests: [],
			responses: [],
			writes: [],
		};
		Object.defineProperty(globalThis, '__aup4BrowserProbe', { configurable: true, value: state });
		const NativeWorker = globalThis.Worker;
		globalThis.Worker = class extends NativeWorker {
			constructor(url, options) {
				super(url, options);
				this.isAup4Worker = options?.name === 'kw-media-audacity-projects';
				if (!this.isAup4Worker) return;
				this.addEventListener('message', ({ data: message }) => {
					if (message?.testAudacityExportStorageRefused) state.refusedExportStorage = true;
					const requestType = state.requestById[message?.id] || null;
					state.responses.push({
						requestType,
						kind: message?.progress ? 'progress' : message?.error ? 'error' : 'result',
						code: message?.error?.code || null,
					});
				});
			}
			postMessage(message, ...options) {
				if (this.isAup4Worker && message?.type !== 'cancel') {
					state.requestById[message.id] = message.type;
					state.requests.push({
						type: message.type,
						projectId: message.args?.projectId || null,
						transferCount: Array.isArray(options[0]) ? options[0].length : 0,
					});
				}
				return super.postMessage(message, ...options);
			}
		};
		Object.defineProperty(globalThis, 'showSaveFilePicker', {
			configurable: true,
			value: async (options) => {
				state.pickerOptions.push({
					suggestedName: options.suggestedName,
					accept: options.types?.[0]?.accept || null,
				});
				if (state.cancelPicker) throw new DOMException('The save was cancelled.', 'AbortError');
				if (state.blockPicker) throw new DOMException('The picker is unavailable in this context.', 'SecurityError');
				return {
					name: options.suggestedName,
					async createWritable() {
						if (state.denyWriter) throw new DOMException('Write permission is no longer available.', 'NotAllowedError');
						return {
							async write(value) {
								if (state.failWrite) throw new DOMException('The destination is full.', 'QuotaExceededError');
								const blob = value instanceof Blob ? value : new Blob([value]);
								const bytes = new Uint8Array(await blob.arrayBuffer());
								state.writes.push({
									size: bytes.byteLength,
									signature: new TextDecoder().decode(bytes.subarray(0, 15)),
								});
							},
							async close() { state.closeCalls += 1; },
							async abort() { state.abortCalls += 1; },
						};
					},
				};
			},
		});
	});
}

function requestLog(page) {
	return page.evaluate(() => globalThis.__aup4BrowserProbe.requests);
}

async function requestTypes(page) {
	return (await requestLog(page)).map(({ type }) => type);
}

function responseLog(page) {
	return page.evaluate(() => globalThis.__aup4BrowserProbe.responses);
}
