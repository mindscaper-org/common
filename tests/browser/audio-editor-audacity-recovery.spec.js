/* SPDX-License-Identifier: AGPL-3.0-only */

import { setTimeout as delay } from 'node:timers/promises';
import initSqlJs from 'sql.js';
import { createAup3Fixture, expect, test } from './audio-editor-test-fixtures.js';
import { bootEditor, chooseFileAction, chooseNestedCommandAction, closeAup4CompatibilityReport,
	collectClientErrors, disableNativeSavePicker, downloadBytes, waitForProjectActivation } from './audio-editor-test-helpers.js';
import { AUDACITY_BINARY_XML_FIELDS, audacityXmlAttributes, audacityXmlChildren, decodeAudacityBinaryXml, encodeAudacityBinaryXml } from '../../src/common/editor/audacity-binary-xml.js';
import { validateAup3Database, writeAup3Document } from '../../src/common/editor/aup3-database.ts';
import { AUP3_AUDACITY_VERSION, AUP3_USER_VERSION } from '../../src/common/editor/aup3-profile.ts';
import { decodeAudacityProjectTree } from '../../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, insertAup4SampleBlock, readAup4Document, readAup4SampleBlock, upgradeAudacityProjectDatabase, validateAup4Database, writeAup4Document } from '../../src/common/editor/aup4-database.js';
import { createAup4SampleBlock } from '../../src/common/editor/aup4-profile.js';
import { AUP4_AUDACITY_VERSION, AUP4_BINARY_XML_VERSION } from '../../src/common/editor/aup4-profile-values.js';
import { firstSequence, projectTreeWithBlocks, projectWithBlocks } from '../helpers/aup4-database-harness.js';
import { createAudacityDamagedOverflowFixture } from '../helpers/audacity-damaged-overflow-fixture.ts';
import { createFixtureArray } from '../helpers/generated-fixture-arrays.ts';

test('recovery assesses missing audio at an implicit offset and preserves native document metadata', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const original = await createAup3Fixture({ autosave: true, tracks: [{ name: 'Voice', clips: [{ name: 'Take', offset: 2,
		blocks: [{ id: 1, samples: [0.25] }, { id: 2, samples: [0.5, -0.5], missing: true, omitStart: true }] }] }] });
	await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Recover Audacity project']);
	const dialog = page.getByRole('dialog', { name: 'Recover Audacity project', exact: true });
	await dialog.locator('input[type="file"]').setInputFiles({ name: 'broken.aup3', mimeType: 'application/x-audacity-project', buffer: Buffer.from(original) });
	const assessment = dialog.getByRole('region', { name: 'Recovery assessment', exact: true });
	await expect(assessment).toBeVisible();
	await assessment.getByText('Missing audio ranges', { exact: true }).last().click();
	await expect(assessment.getByRole('cell', { name: 'Voice', exact: true })).toBeVisible();
	await expect(assessment.getByRole('cell', { name: 'Take', exact: true })).toBeVisible();
	const downloading = page.waitForEvent('download');
	await dialog.getByRole('button', { name: 'Save repaired Audacity copy', exact: true }).click();
	const download = await downloading;
	expect(download.suggestedFilename()).toMatch(/^broken[ _]\(Recovered\)\.aup3$/u);
	const SQL = await initSqlJs();
	const source = new SQL.Database(original), repaired = new SQL.Database(await downloadBytes(download));
	try {
		expect(repaired.exec('SELECT dict, doc FROM project')[0].values).toEqual(source.exec('SELECT dict, doc FROM project')[0].values);
		expect(repaired.exec('SELECT dict FROM autosave')[0].values).toEqual(source.exec('SELECT dict FROM autosave')[0].values);
		const [[dictionary, document]] = repaired.exec('SELECT dict, doc FROM autosave')[0].values;
		const tokens = decodeAudacityBinaryXml(dictionary, document).documentTokens;
		const blocks = tokens.filter(token => token.name === 'blockid');
		expect(blocks.map(token => token.value)).toEqual([1, -2]);
		expect(tokens.filter(token => token.name === 'start').map(token => token.value)).toEqual([0]);
	} finally { source.close(); repaired.close(); }
	await expect(dialog).toBeHidden();
});

test('an Audacity unsaved project is recoverable through the existing recovery menu', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	await recoverThroughMenu(page, editor, 'recording.aup4unsaved', await createAup3Fixture());
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened');
	await expect(editor).toHaveAttribute('data-clip-count', '1');
});

test('Audacity editing-copy recovery retains the exact cut around adjacent missing blocks', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const bytes = await createAup3Fixture({ tracks: [{ name: 'Voice', clips: [{ name: 'Take', offset: 2, blocks: [
		{ id: 1, samples: [0.25, -0.5] }, { id: 2, samples: [0.5, 0.75], missing: true },
		{ id: 3, samples: [-0.75], missing: true, omitStart: true }, { id: 4, samples: [-0.25] },
	] }] }] });
	await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Recover Audacity project']);
	const dialog = page.getByRole('dialog', { name: 'Recover Audacity project', exact: true });
	await dialog.locator('input[type="file"]').setInputFiles({ name: 'Adjacent missing blocks.aup3', mimeType: 'application/x-audacity-project', buffer: Buffer.from(bytes) });
	await expect(dialog.getByRole('region', { name: 'Recovery assessment', exact: true })).toBeVisible();
	await expect(dialog.getByRole('button', { name: 'Save repaired Audacity copy', exact: true })).toBeDisabled();
	await dialog.getByRole('button', { name: 'Recover project file', exact: true }).click();
	await expect(dialog).toBeHidden();
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await editor.getByRole('region', { name: 'AUP3 Compatibility Report', exact: true })
		.getByRole('button', { name: 'View report', exact: true }).click();
	const report = page.getByRole('dialog', { name: 'AUP3 Compatibility Report', exact: true });
	await expect(report).toContainText('3 unavailable audio samples were replaced with silence');
	await closeAup4CompatibilityReport(report);
	const copy = await exportAudacityCopy(page, editor);
	expect(copy.project.clips[0].timelineStartFrame).toBe(96_000);
	expect(copy.project.clips[0].durationFrames).toBe(6);
	expect(Array.from(copy.sources[0].channels[0])).toEqual([0.25, -0.5, 0, 0, 0, -0.25]);
});

for (const [generation, suffix, validate] of [['aup3', 'aup4', validateAup3Database], ['aup4', 'aup3', validateAup4Database]]) {
	test(`renamed ${generation.toUpperCase()} projects use their native profile for Open and recovery`, async ({ page }) => {
		const SQL = await initSqlJs();
		const database = new SQL.Database(await createAup3Fixture({ tracks: [
			{ name: 'Audio', clips: [{ blocks: [{ samples: [0.25, -0.5] }, { samples: [0.75] }] }] },
			{ name: 'Empty with high fader', gain: 5 },
		] }));
		let bytes, damaged, originalVersion, remainingPcm;
		try {
			database.exec('PRAGMA page_size = 65536; VACUUM');
			const { dictionary, document } = readAup4Document(database);
			const { root } = decodeAudacityBinaryXml(dictionary, document);
			if (generation === 'aup3') {
				database.exec(`PRAGMA user_version = ${AUP3_USER_VERSION}`);
				audacityXmlAttributes(root, 'audacityversion')[0].value = AUP3_AUDACITY_VERSION;
				writeAup3Document(database, encodeAudacityBinaryXml(root), { autosave: false });
			} else {
				upgradeAudacityProjectDatabase(database);
				audacityXmlAttributes(root, 'version')[0].value = AUP4_BINARY_XML_VERSION;
				audacityXmlAttributes(root, 'audacityversion')[0].value = AUP4_AUDACITY_VERSION;
				writeAup4Document(database, encodeAudacityBinaryXml(root), { autosave: false });
			}
			originalVersion = validate(database).userVersion;
			bytes = database.export();
			remainingPcm = database.exec('SELECT samples FROM sampleblocks WHERE blockid = 1')[0].values;
			database.exec('DELETE FROM sampleblocks WHERE blockid = 2');
			damaged = database.export();
		} finally { database.close(); }

		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/');
		const name = `Renamed.${suffix}`;
		await openThroughMenu(page, editor, name, bytes);
		await expect(editor.getByRole('status', { name: /Audacity project opened/ })).toBeVisible();
		await expect(editor.getByRole('region', { name: `${generation.toUpperCase()} Compatibility Report`, exact: true })).toBeVisible();

		await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Recover Audacity project']);
		const dialog = page.getByRole('dialog', { name: 'Recover Audacity project', exact: true });
		await dialog.locator('input[type="file"]').setInputFiles({ name, mimeType: 'application/x-audacity-project', buffer: Buffer.from(damaged) });
		const [download] = await Promise.all([
			page.waitForEvent('download'),
			dialog.getByRole('button', { name: 'Save repaired Audacity copy', exact: true }).click(),
		]);
		expect(download.suggestedFilename().replaceAll('_', ' ')).toBe(`Renamed (Recovered).${generation}`);
		const repaired = new SQL.Database(await downloadBytes(download));
		try {
			expect(validate(repaired).userVersion).toBe(originalVersion);
			expect(repaired.exec('SELECT samples FROM sampleblocks')[0].values).toEqual(remainingPcm);
			const { dictionary, document } = readAup4Document(repaired);
			expect(decodeAudacityBinaryXml(dictionary, document).documentTokens.filter(token => token.name === 'blockid').map(token => token.value)).toEqual([1, -1]);
		} finally { repaired.close(); }
	});
}

test('desktop Audacity recovery reports omitted WAL edits before saving or opening the verified commit', async ({ page }) => {
	const bytes = await createAup3Fixture();
	const id = 'a'.repeat(64), name = 'interrupted.aup3', mimeType = 'application/x-audacity-project';
	const url = `soundscaper-app://bundle/_desktop/read/selected-range-v1/${id}/${name}`;
	await page.addInitScript(descriptor => {
		const state = { choices: [], savedBytes: [], target: null };
		globalThis.__testWalRecovery = state;
		globalThis.soundscaperDesktop = { v1: {
			chooseFiles: async ({ purpose }) => {
				state.choices.push(purpose);
				return purpose === 'audacity-recovery' ? [descriptor] : [];
			},
			releaseRead: async () => true,
			chooseSaveTarget: async request => { state.target = request; return { id: 'output', name: request.suggestedName }; },
			releaseSaveTarget: async () => true,
			beginWrite: async () => { state.savedBytes = []; return { writeId: 'native-copy' }; },
			writeChunk: async ({ offset, bytes }) => {
				state.savedBytes.push(...bytes);
				return { nextOffset: offset + bytes.length };
			},
			finishWrite: async () => ({ byteLength: state.savedBytes.length }),
		} };
	}, { id, url, name, mimeType, readProfile: 'selected-range-v1', lastModified: 1, size: bytes.length, audacityWalTailOmitted: true });
	await page.route(/\/assets\/aup4-worker-[^/?]+\.js(?:\?.*)?$/u, async route => {
		const response = await route.fetch();
		// The protocol handler is native. Serve its already verified snapshot to the real worker.
		const prelude = `
			const savedCommit = Uint8Array.from(atob(${JSON.stringify(Buffer.from(bytes).toString('base64'))}), c => c.charCodeAt(0));
			const fetchOther = globalThis.fetch.bind(globalThis);
			let endFirstResponseEarly = true;
			globalThis.fetch = async (input, init) => {
				if (input !== ${JSON.stringify(url)}) return fetchOther(input, init);
				const [, start, end] = /^bytes=(\\d+)-(\\d+)$/.exec(new Headers(init.headers).get('Range'));
				const body = savedCommit.slice(Number(start), Number(end) + 1);
				const responseBody = endFirstResponseEarly ? body.subarray(0, -1) : body;
				endFirstResponseEarly = false;
				return new Response(responseBody, { status: 206, headers: {
					'Content-Type': ${JSON.stringify(mimeType)}, 'Content-Length': body.length, 'Accept-Ranges': 'bytes',
					'Content-Range': 'bytes ' + start + '-' + end + '/' + savedCommit.length,
				} });
			};`;
		return route.fulfill({ response, body: `${prelude}\n${await response.text()}` });
	});

	const editor = await bootEditor(page, '/embed/en/');
	const chooseSnapshot = async () => {
		await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Recover Audacity project']);
		const dialog = page.getByRole('dialog', { name: 'Recover Audacity project', exact: true });
		await dialog.getByRole('button', { name: 'Audacity project file', exact: true }).click();
		await expect(dialog.getByRole('region', { name: 'Recovery assessment', exact: true })).toContainText('Edits in the damaged tail may be missing.');
		return dialog;
	};
	const saving = await chooseSnapshot();
	await saving.getByRole('button', { name: 'Save repaired Audacity copy', exact: true }).click();
	await expect(saving).toBeHidden();
	const { target, savedBytes } = await page.evaluate(() => globalThis.__testWalRecovery);
	expect(target).toMatchObject({ purpose: 'audacity-recovery', suggestedName: 'interrupted (Recovered).aup3' });
	const SQL = await initSqlJs();
	const source = new SQL.Database(bytes), saved = new SQL.Database(Uint8Array.from(savedBytes));
	try {
		expect(saved.exec('SELECT dict, doc FROM project')).toEqual(source.exec('SELECT dict, doc FROM project'));
		expect(saved.exec('SELECT samples FROM sampleblocks')).toEqual(source.exec('SELECT samples FROM sampleblocks'));
	} finally { source.close(); saved.close(); }

	const editing = await chooseSnapshot();
	await editing.getByRole('button', { name: 'Recover project file', exact: true }).click();
	await expect(editing).toBeHidden();
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await editor.getByRole('region', { name: 'AUP3 Compatibility Report', exact: true }).getByRole('button', { name: 'View report', exact: true }).click();
	await expect(page.getByRole('dialog', { name: 'AUP3 Compatibility Report', exact: true })).toContainText('Edits in the damaged tail may be missing.');
	expect(await page.evaluate(() => globalThis.__testWalRecovery.choices)).toEqual(['audacity-recovery', 'audacity-recovery']);
});

test('recovery assessment pages every missing location without importing the project', async ({ page }) => {
	const editor = await bootEditor(page, '/embed/en/');
	const bytes = await createAup3Fixture({ tracks: [{ name: 'Voice', clips: createFixtureArray(101, index => ({
		name: `Lost ${String(index + 1)}`, offset: index, samples: [0.5], missingBlock: true,
	})) }] });
	await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Recover Audacity project']);
	const dialog = page.getByRole('dialog', { name: 'Recover Audacity project', exact: true });
	await dialog.locator('input[type="file"]').setInputFiles({ name: 'many-missing.aup3', mimeType: 'application/x-audacity-project', buffer: Buffer.from(bytes) });
	const assessment = dialog.getByRole('region', { name: 'Recovery assessment', exact: true });
	await expect(assessment).toBeVisible();
	await assessment.getByText('Missing audio ranges', { exact: true }).last().click();
	await expect(assessment.getByRole('cell', { name: 'Lost 1', exact: true })).toBeVisible();
	await expect(assessment.getByRole('cell', { name: 'Lost 101', exact: true })).toHaveCount(0);
	await assessment.getByRole('button', { name: 'Next affected ranges', exact: true }).click();
	await expect(assessment.getByRole('cell', { name: 'Lost 101', exact: true })).toBeVisible();
	await assessment.getByRole('button', { name: 'Previous affected ranges', exact: true }).click();
	await expect(assessment.getByRole('cell', { name: 'Lost 1', exact: true })).toBeVisible();
});

test('Recover Audacity project salvages damaged SQLite audio prefixes through the normal dialog', async ({ page }) => {
	test.setTimeout(90_000);
	await disableNativeSavePicker(page);
	const errors = collectClientErrors(page);
	const editor = await bootEditor(page, '/embed/en/');
	await recoverThroughMenu(page, editor, 'damaged-overflow.aup3', await createAudacityDamagedOverflowFixture());
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await editor.getByRole('region', { name: 'AUP3 Compatibility Report', exact: true })
		.getByRole('button', { name: 'View report', exact: true }).click();
	const report = page.getByRole('dialog', { name: 'AUP3 Compatibility Report', exact: true });
	await expect(report).toContainText('recovered from live database pages');
	await expect(report).toContainText('samples were replaced with silence');
	await closeAup4CompatibilityReport(report);
	const copy = await exportAudacityCopy(page, editor);
	const samples = Array.from(copy.sources[0].channels[0]);
	const firstSilent = samples.indexOf(0);
	expect(firstSilent).toBeGreaterThan(0); expect(firstSilent).toBeLessThan(8192);
	expect(samples.slice(0, firstSilent)).toEqual(createFixtureArray(firstSilent, index => index % 2 ? -0.5 : 0.25));
	expect(samples.slice(firstSilent).every(sample => sample === 0)).toBe(true);
	expect(copy.project.clips[0].timelineStartFrame).toBe(96_000);
	expect(copy.project.clips[0].durationFrames).toBe(8192);
	expect(errors).toEqual([]);
});

test('Recover Audacity project opens a large edit and reports native clip metadata omitted within document limits', async ({ page }) => {
	test.setTimeout(90_000);
	const editor = await bootEditor(page, '/embed/en/');
	const bytes = await createAup3Fixture({ tracks: [{ name: 'Long edit', clips: createFixtureArray(771, index => ({
		offset: index * 2, samples: [0.25, -0.5], envelope: true,
	})) }] });
	// Leave time for 771 source publications within this workflow's existing 90-second limit.
	await recoverThroughMenu(page, editor, 'large-edit.aup3', bytes, { timeout: 80_000 });
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 60_000 });
	await expect(editor).toHaveAttribute('data-clip-count', '771');
	await editor.getByRole('region', { name: 'AUP3 Compatibility Report', exact: true })
		.getByRole('button', { name: 'View report', exact: true }).click();
	const report = page.getByRole('dialog', { name: 'AUP3 Compatibility Report', exact: true });
	await expect(report).toContainText('Audacity-only clip XML and original sample-block boundary hints were omitted');
	await expect(report).toContainText('Editable audio, clip timing, envelopes and track state were retained');
	await closeAup4CompatibilityReport(report);
});

test.afterEach(async ({ page }, testInfo) => {
	await attachRecoveryWorkerDiagnostics(page, testInfo);
});

test('File Open keeps an Audacity project editable after its temporary OPFS write fails', async ({ page, browserName }) => {
	test.skip(browserName !== 'chromium', 'This case injects a fault into the Chromium OPFS worker.');
	await page.addInitScript(() => {
		const BrowserWorker = globalThis.Worker;
		globalThis.Worker = class extends BrowserWorker {
			constructor(url, options) {
				super(url, options);
				if (options?.name === 'kw-media-audacity-projects') {
					this.addEventListener('message', ({ data }) => {
						if (data.testAudacityStorageRefused) globalThis.__testAudacityStorageRefused = true;
					});
				}
			}
		};
	});
	await page.route(/\/assets\/aup4-worker-[^/?]+\.js(?:\?.*)?$/u, async (route) => {
		const response = await route.fetch();
		const prelude = `
			const originalWrite = FileSystemSyncAccessHandle.prototype.write;
			FileSystemSyncAccessHandle.prototype.write = function (bytes, options) {
				if (bytes.length >= 100 && new TextDecoder().decode(bytes.subarray(0, 15)) === 'SQLite format 3') {
					postMessage({ testAudacityStorageRefused: true });
					throw new DOMException('Injected Audacity temporary write failure.', 'QuotaExceededError');
				}
				return originalWrite.call(this, bytes, options);
			};`;
		return route.fulfill({ response, body: `${prelude}\n${await response.text()}` });
	});
	const editor = await bootEditor(page, '/embed/en/');
	const bytes = await createAup3Fixture({ tracks: [{ name: 'Keep this track', clips: [{ samples: [0.25, -0.5] }] }] });
	await openThroughMenu(page, editor, 'temporary-storage.aup3', bytes);
	await expect.poll(() => page.evaluate(() => globalThis.__testAudacityStorageRefused)).toBe(true);
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened');
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved');
});

test('File Open recovers missing AUP3 audio at implicit offsets and exports an editable repaired copy', async ({ page }) => {
	test.setTimeout(90_000);
	await disableNativeSavePicker(page);
	await observeWorkerRecovery(page);
	const errors = collectClientErrors(page);
	const editor = await bootEditor(page, '/embed/en/');
	const bytes = await createAup3Fixture({ tracks: [{ name: 'Recoverable recording', clips: [{ offset: 2,
		blocks: [{ id: 1, samples: [0.25, -0.5], omitStart: true },
			{ id: 2, samples: [0.75, 0.5, 0.25], missing: true, omitStart: true },
			{ id: 3, samples: [-0.25], omitStart: true }] }] }] });
	await openThroughMenu(page, editor, 'missing-block.aup3', bytes);
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
	expect(await page.evaluate(() => globalThis.__audacityRecoveryOpenRequests)).toEqual([false, true]);
	await editor.getByRole('region', { name: 'AUP3 Compatibility Report', exact: true })
		.getByRole('button', { name: 'View report', exact: true }).click();
	const report = page.getByRole('dialog', { name: 'AUP3 Compatibility Report', exact: true });
	await expect(report).toContainText('3 of 3 samples were replaced with silence');
	await expect(report).toContainText('original Audacity file is unchanged');
	await closeAup4CompatibilityReport(report);
	const copy = await exportAudacityCopy(page, editor);
	expect(copy.project.clips[0].timelineStartFrame).toBe(96_000);
	expect(copy.project.clips[0].durationFrames).toBe(6);
	expect(Array.from(copy.sources[0].channels[0])).toEqual([0.25, -0.5, 0, 0, 0, -0.25]);
	// Lazy recovery imports must not install a second worker dispatcher.
	expect(await page.evaluate(() => globalThis.__audacityRecoveryDuplicateReplies)).toEqual([]);
	expect(errors).toEqual([]);
});

test('File Open recovers AUP3 and AUP4 audio with an unused unreadable dictionary name', async ({ page }) => {
	test.setTimeout(90_000);
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const samples = [0.25, -0.5, 0.75, 0];
	for (const generation of ['aup3', 'aup4']) {
		await test.step(generation.toUpperCase(), async () => {
			const bytes = await nativeFixtureWithUnreadableUnusedName(generation, samples);
			const previousProjectId = await editor.getAttribute('data-project-id');
			await openThroughMenu(page, editor, `Unreadable unused name.${generation}`, bytes);
			await expect.poll(() => editor.getAttribute('data-project-id'), { timeout: 30_000 }).not.toBe(previousProjectId);
			await waitForProjectActivation(editor);
			await expect(editor.locator('[data-status]')).toContainText('Audacity project opened');
			await expect(editor).toHaveAttribute('data-clip-count', '1');
			await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
			const reportTitle = `${generation.toUpperCase()} Compatibility Report`;
			await editor.getByRole('region', { name: reportTitle, exact: true })
				.getByRole('button', { name: 'View report', exact: true }).click();
			const report = page.getByRole('dialog', { name: reportTitle, exact: true });
			await expect(report).toContainText('Unreadable dictionary names unused by the document were left out of the recovered editing copy.');
			await expect(report).toContainText('original Audacity file is unchanged');
			await closeAup4CompatibilityReport(report);

			const copy = await exportAudacityCopy(page, editor);
			expect(copy.project.clips).toHaveLength(1);
			expect(copy.project.clips[0]).toMatchObject({
				timelineStartFrame: 88_200, durationFrames: samples.length, sourceStartFrame: 0, sourceDurationFrames: samples.length,
			});
			expect(copy.sources).toHaveLength(1);
			expect(Array.from(copy.sources[0].channels[0])).toEqual(samples);
		});
	}
});

test('File Open drops a damaged autosave in its private copy and recovers the saved AUP3 document', async ({ page }) => {
	test.setTimeout(90_000);
	await disableNativeSavePicker(page);
	await observeWorkerRecovery(page);
	const editor = await bootEditor(page, '/embed/en/');
	const SQL = await initSqlJs();
	const database = new SQL.Database(await createAup3Fixture({ SQL, autosave: true }));
	let bytes;
	try {
		database.run('UPDATE autosave SET doc = substr(doc, 1, length(doc) - 1)');
		bytes = database.export();
	} finally { database.close(); }
	await openThroughMenu(page, editor, 'damaged-autosave.aup3', bytes);
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
	expect(await page.evaluate(() => globalThis.__audacityRecoveryOpenRequests)).toEqual([false, true]);
	await editor.getByRole('region', { name: 'AUP3 Compatibility Report', exact: true })
		.getByRole('button', { name: 'View report', exact: true }).click();
	const report = page.getByRole('dialog', { name: 'AUP3 Compatibility Report', exact: true });
	await expect(report).toContainText('Used the project document');
	await expect(report).toContainText('Unreadable project documents and edits available only in them were not recovered');
	await closeAup4CompatibilityReport(report);
	const copy = await exportAudacityCopy(page, editor);
	expect(Array.from(copy.sources[0].channels[0])).toEqual([0.25, -0.5, 0.75, 0]);
});

test('File Open recovers an AUP4 history document when autosave and saved documents are damaged', async ({ page }) => {
	test.setTimeout(90_000);
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const SQL = await initSqlJs();
	const database = new SQL.Database();
	let bytes;
	try {
		initializeAup4Database(database);
		const blockId = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.25, -0.5)));
		writeAup4Document(database, projectWithBlocks(blockId, 2), { autosave: false });
		writeAup4Document(database, projectWithBlocks(blockId, 2), { autosave: false });
		writeAup4Document(database, projectWithBlocks(blockId, 2));
		database.run('UPDATE autosave SET doc = x\'ff\'');
		database.run('UPDATE project SET doc = x\'ff\'');
		database.run('UPDATE project_history SET doc = x\'ff\' WHERE generation = 2');
		bytes = database.export();
	} finally { database.close(); }
	await openThroughMenu(page, editor, 'damaged-project-history.aup4', bytes);
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
	await editor.getByRole('region', { name: 'AUP4 Compatibility Report', exact: true })
		.getByRole('button', { name: 'View report', exact: true }).click();
	const report = page.getByRole('dialog', { name: 'AUP4 Compatibility Report', exact: true });
	await expect(report).toContainText('Used saved history generation 1');
	await closeAup4CompatibilityReport(report);
	const copy = await exportAudacityCopy(page, editor);
	expect(Array.from(copy.sources[0].channels[0])).toEqual([0.25, -0.5]);
});

test('File Open streams AUP4 blocks with an implicit start without recovery', async ({ page }) => {
	await disableNativeSavePicker(page);
	await observeWorkerRecovery(page);
	const editor = await bootEditor(page, '/embed/en/');
	const SQL = await initSqlJs();
	const database = new SQL.Database();
	let bytes;
	try {
		initializeAup4Database(database);
		const first = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.25, -0.5)));
		const second = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.75)));
		const root = projectTreeWithBlocks([{ blockId: first, start: 0, sampleCount: 2 }, { blockId: second, start: 2, sampleCount: 1 }]);
		const blocks = audacityXmlChildren(firstSequence(root), 'waveblock');
		blocks[0].content = blocks[0].content.filter(entry => entry.name !== 'length');
		blocks[1].content = blocks[1].content.filter(entry => entry.name !== 'start');
		writeAup4Document(database, encodeAudacityBinaryXml(root), { autosave: false });
		bytes = database.export();
	} finally { database.close(); }
	await openThroughMenu(page, editor, 'implicit-block-start.aup4', bytes);
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened');
	expect(await page.evaluate(() => globalThis.__audacityRecoveryOpenRequests)).toEqual([false]);
	const copy = await exportAudacityCopy(page, editor);
	expect(Array.from(copy.sources[0].channels[0])).toEqual([0.25, -0.5, 0.75]);
});

test('File Open recovers an AUP4 clip around an invalid silent block', async ({ page }) => {
	await disableNativeSavePicker(page);
	const editor = await bootEditor(page, '/embed/en/');
	const SQL = await initSqlJs();
	const database = new SQL.Database();
	let bytes;
	try {
		initializeAup4Database(database);
		const blockId = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.25, -0.5)));
		const root = projectTreeWithBlocks([
			{ blockId, start: 0, sampleCount: 2 }, { blockId: -1, start: 2, sampleCount: 3 },
			{ blockId, start: 5, sampleCount: 2 },
		]);
		writeAup4Document(database, encodeAudacityBinaryXml(root));
		bytes = database.export();
	} finally { database.close(); }
	await openThroughMenu(page, editor, 'invalid-silent-block.aup4', bytes);
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
	await expect(editor).toHaveAttribute('data-clip-count', '1');
	const copy = await exportAudacityCopy(page, editor);
	expect(Array.from(copy.sources[0].channels[0])).toEqual([0.25, -0.5, 0, 0, 0, 0.25, -0.5]);
});

test('File Open salvages readable AUP4 rows despite a structurally damaged history page', async ({ page }) => {
	test.setTimeout(90_000);
	await disableNativeSavePicker(page);
	await observeWorkerRecovery(page);
	const editor = await bootEditor(page, '/embed/en/');
	const SQL = await initSqlJs();
	const database = new SQL.Database();
	let bytes;
	try {
		initializeAup4Database(database);
		const blockId = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.of(0.25, -0.5)));
		writeAup4Document(database, projectWithBlocks(blockId, 2), { autosave: false });
		const historyPage = Number(database.exec("SELECT rootpage FROM sqlite_master WHERE name = 'project_history'")[0].values[0][0]);
		bytes = database.export();
		const pageSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(16);
		bytes[(historyPage - 1) * pageSize] = 0xff;
	} finally { database.close(); }
	await openThroughMenu(page, editor, 'damaged-history-page.aup4', bytes);
	await expect(editor.locator('[data-status]')).toContainText('Audacity project opened', { timeout: 30_000 });
	expect(await page.evaluate(() => globalThis.__audacityRecoveryOpenRequests)).toEqual([false, true]);
	await editor.getByRole('region', { name: 'AUP4 Compatibility Report', exact: true })
		.getByRole('button', { name: 'View report', exact: true }).click();
	const report = page.getByRole('dialog', { name: 'AUP4 Compatibility Report', exact: true });
	await expect(report).toContainText('SQLite reported structural damage');
	await closeAup4CompatibilityReport(report);
	const copy = await exportAudacityCopy(page, editor);
	expect(Array.from(copy.sources[0].channels[0])).toEqual([0.25, -0.5]);
});

async function observeWorkerRecovery(page) {
	await page.addInitScript(() => {
		const NativeWorker = globalThis.Worker;
		globalThis.__audacityRecoveryOpenRequests = [];
		globalThis.__audacityRecoveryDuplicateReplies = [];
		const events = [], unanswered = new Map(), workerIds = new WeakMap();
		let workerSequence = 0, totalEvents = 0, collectionErrors = 0, unansweredEvictions = 0;
		const clip = (value) => typeof value === 'string' ? value.slice(0, 64) : null;
		const key = (worker, id) => `${worker}:${id}`;
		const record = (worker, kind, fields = {}) => {
			events.push({ sequence: ++totalEvents, at: performance.now(), worker, kind, ...fields });
			if (events.length > 64) events.shift();
		};
		const request = (worker, message) => {
			try {
				const id = clip(message?.id), type = clip(message?.type);
				const fields = { id, type, recover: type === 'open-file' ? message.args?.recover === true : null };
				record(worker, 'request', fields);
				if (id && type !== 'cancel') {
					unanswered.set(key(worker, id), { worker, ...fields, at: performance.now() });
					if (unanswered.size > 64) {
						unanswered.delete(unanswered.keys().next().value);
						unansweredEvictions++;
					}
				}
			} catch { collectionErrors++; }
		};
		const reply = (worker, message) => {
			try {
				const id = clip(message?.id), pending = unanswered.get(key(worker, id));
				const fields = { id, type: pending?.type ?? null };
				if (message?.progress) {
					record(worker, 'progress', { ...fields, phase: clip(message.progress.phase),
						value: Number.isFinite(message.progress.value) ? message.progress.value : null });
				} else {
					record(worker, message?.error ? 'reply-error' : 'reply-result', { ...fields,
						errorName: clip(message?.error?.name), errorCode: clip(message?.error?.code) });
					unanswered.delete(key(worker, id));
				}
			} catch { collectionErrors++; }
		};
		Object.defineProperty(globalThis, '__audacityRecoveryWorkerDiagnostic', { value: { read: () => {
			const retained = [...events], pending = [...unanswered.values()];
			const requests = globalThis.__audacityRecoveryOpenRequests;
			for (;;) {
				const body = JSON.stringify({ available: true, eventCapacity: 64, unansweredCapacity: 64,
					totalEvents, droppedEvents: totalEvents - retained.length,
					unansweredEvictions, unansweredOmitted: unanswered.size - pending.length,
					collectionErrors, events: retained, unansweredRequests: pending,
					openRequests: requests.slice(-128), openRequestCount: requests.length,
					openRequestsOmitted: Math.max(0, requests.length - 128), byteLimit: 32_768 });
				if (new TextEncoder().encode(body).byteLength <= 32_768) return body;
				if (retained.length) retained.shift();
				else if (pending.length) pending.shift();
				else return JSON.stringify({ available: false, reason: 'Recovery diagnostic exceeded its byte bound.' });
			}
		} } });
		globalThis.Worker = class extends NativeWorker {
			constructor(url, options) {
				super(url, options); this.audacity = options?.name === 'kw-media-audacity-projects';
				if (this.audacity) {
					const replies = new Set();
					this.addEventListener('message', ({ data }) => {
						if (!data.id || data.progress) return;
						if (replies.has(data.id)) globalThis.__audacityRecoveryDuplicateReplies.push(data.id);
						replies.add(data.id);
					});
					try {
						const worker = ++workerSequence;
						workerIds.set(this, worker);
						this.addEventListener('message', (event) => reply(worker, event.data));
						for (const kind of ['error', 'messageerror']) this.addEventListener(kind, () => {
							try { record(worker, kind); } catch { collectionErrors++; }
						});
					} catch { collectionErrors++; }
				}
			}
			postMessage(message, ...options) {
				if (this.audacity && message.type === 'open-file') globalThis.__audacityRecoveryOpenRequests.push(message.args.recover === true);
				const result = super.postMessage(message, ...options);
				if (this.audacity) request(workerIds.get(this), message);
				return result;
			}
		};
	});
}

async function attachRecoveryWorkerDiagnostics(page, testInfo) {
	if (testInfo.status === testInfo.expectedStatus) return;
	const deadline = new AbortController();
	let body;
	try {
		body = await Promise.race([
			page.evaluate(() => globalThis.__audacityRecoveryWorkerDiagnostic?.read()
				?? JSON.stringify({ available: false, reason: 'Recovery worker recorder was not installed in this document.' })),
			delay(1_000, JSON.stringify({ available: false, reason: 'Recovery diagnostic read deadline exceeded.' }),
				{ signal: deadline.signal, ref: false }),
		]);
		if (Buffer.byteLength(body) > 32_768) throw new Error('Recovery diagnostic exceeded its byte bound.');
		JSON.parse(body);
	} catch (error) {
		body = JSON.stringify({ available: false, error: String(error).slice(0, 512) });
	} finally { deadline.abort(); }
	await testInfo.attach('audacity-recovery-worker-diagnostics', { body, contentType: 'application/json' }).catch(() => undefined);
}

async function openThroughMenu(page, editor, name, bytes) {
	const chooser = page.waitForEvent('filechooser');
	await chooseFileAction(page, editor, 'Open');
	await (await chooser).setFiles({ name, mimeType: 'application/x-audacity-project', buffer: Buffer.from(bytes) });
}

async function nativeFixtureWithUnreadableUnusedName(generation, samples) {
	const SQL = await initSqlJs();
	const database = generation === 'aup3' ? new SQL.Database(await createAup3Fixture({
		sampleRate: 44_100, tracks: [{ name: 'Voice', clips: [{ name: 'Take', offset: 2, samples }] }],
	})) : new SQL.Database();
	try {
		if (generation === 'aup4') {
			initializeAup4Database(database);
			const blockId = insertAup4SampleBlock(database, createAup4SampleBlock(Float32Array.from(samples)));
			const root = projectTreeWithBlocks([{ blockId, start: 0, sampleCount: samples.length }]);
			const [clip] = audacityXmlChildren(audacityXmlChildren(root, 'wavetrack')[0], 'waveclip');
			audacityXmlAttributes(clip, 'offset')[0].value = 2;
			writeAup4Document(database, encodeAudacityBinaryXml(root), { autosave: false });
			database.run('DELETE FROM project_history');
		}
		const { dictionary, document } = readAup4Document(database);
		const decoded = decodeAudacityBinaryXml(dictionary, document);
		expect(decoded.charSize).toBe(1);
		expect(decoded.dictionaryTokens.every(token => token.id !== 65_535)).toBe(true);
		const damaged = Uint8Array.from([...dictionary, AUDACITY_BINARY_XML_FIELDS.NAME, 255, 255, 1, 0, 0xff]);
		database.run('UPDATE project SET dict = ? WHERE id = 1', [damaged]);
		return database.export();
	} finally { database.close(); }
}

async function recoverThroughMenu(page, editor, name, bytes, { timeout = 60_000 } = {}) {
	await chooseNestedCommandAction(page, editor, 'File', ['Project management', 'Recover Audacity project']);
	const dialog = page.getByRole('dialog', { name: 'Recover Audacity project', exact: true });
	await dialog.locator('input[type="file"]').setInputFiles({ name, mimeType: 'application/x-audacity-project', buffer: Buffer.from(bytes) });
	await dialog.getByRole('button', { name: 'Recover project file', exact: true }).click();
	await expect(dialog).toBeHidden({ timeout });
}

async function exportAudacityCopy(page, editor) {
	const downloading = page.waitForEvent('download');
	await chooseNestedCommandAction(page, editor, 'File', ['Export other', 'Export AUP4']);
	const bytes = await downloadBytes(await downloading);
	const SQL = await initSqlJs();
	const database = new SQL.Database(bytes);
	try {
		const [[dictionary, document]] = database.exec('SELECT dict, doc FROM project WHERE id = 1')[0].values;
		return await decodeAudacityProjectTree(decodeAudacityBinaryXml(dictionary, document).root,
			(blockId) => readAup4SampleBlock(database, blockId));
	} finally { database.close(); }
}
