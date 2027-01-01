/* SPDX-License-Identifier: AGPL-3.0-only */

import { capturePassingScreenshot } from './helpers/passing-screenshots.js';
import { expect, monoTone, readFile, test } from './audio-editor-test-fixtures.js';
import { encodeAudacityBinaryXml } from '../../src/common/editor/audacity-binary-xml.js';
import { nativeEffectId } from '../../src/common/editor/aup4-effect-profiles.js';
import { createAup4ProjectDocument } from '../../src/common/editor/aup4-profile.js';
import { nativeCloudHash, nativeCloudMetadata, tagNativeCloudBlock } from '../../src/common/editor/audiocom-native-project.ts';
import { createCurrentAudioEditorProject } from '../../src/common/editor/project-current.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../../src/common/editor/project-media-factory.ts';
import { loadWavPackWasm } from '../../src/common/editor/wavpack/runtime.js';
import { maximumWavPackPayloadBytes } from '../../src/common/editor/wavpack/pcm.js';
import {
	bootEditor,
	chooseCommandAction,
	closeDialog,
	collectClientErrors,
	commitInput,
	disableNativeSavePicker,
	downloadBytes,
	importFiles,
	registerAudioEditorHooks,
	waitForEditor,
} from './audio-editor-test-helpers.js';

registerAudioEditorHooks();

const FADE_STEPS = [
	'Select: start 0, end 1', 'Fade In',
	'Select: start 0, end 1, relativeTo project-end', 'Fade Out',
	'Select: start 0, end 0',
];

async function openManager(page, editor) {
	await chooseCommandAction(page, editor, 'Tools', 'Macro manager');
	const manager = page.getByRole('dialog', { name: 'Macro manager', exact: true });
	await expect(manager).toBeVisible();
	await expect(manager).toHaveAttribute('data-macro-manager', '');
	return manager;
}

async function importNativeMacro(page, manager, name, steps, filename = 'from-audacity.aumacro') {
	const choosing = page.waitForEvent('filechooser');
	await manager.getByRole('button', { name: 'Import macro', exact: true }).click();
	await (await choosing).setFiles({ name: filename, mimeType: filename.endsWith('.txt') ? 'text/plain' : 'application/json',
		buffer: Buffer.from(JSON.stringify({ metadata: { fileVersion: '1.0' }, name, steps })) });
	await expect(manager.getByLabel('Macro name', { exact: true })).toHaveValue(name);
}

async function runMacroDownload(page, manager, fileName, browserName) {
	await page.evaluate(() => {
		document.addEventListener('click', event => {
			if (event.target instanceof HTMLAnchorElement && event.target.download) {
				document.documentElement.dataset.macroDownloadName = event.target.download;
			}
		}, { capture: true });
	});
	const [download] = await Promise.all([
		page.waitForEvent('download'), manager.getByRole('button', { name: 'Run macro', exact: true }).click(),
	]);
	await expect(page.locator('html')).toHaveAttribute('data-macro-download-name', fileName);
	// WebKit can replace spaces in the filename after the page requests the download.
	const suggestedNames = browserName === 'webkit' ? [fileName, fileName.replaceAll(' ', '_')] : [fileName];
	expect(suggestedNames).toContain(download.suggestedFilename());
	return download;
}

function macrosPaletteStyleLoaded(page) {
	return page.evaluate(() => Array.from(document.styleSheets).some((sheet) => {
		try {
			return Array.from(sheet.cssRules).some((rule) =>
				rule instanceof CSSStyleRule && rule.selectorText.includes('.audio-editor-macros-palette__content'));
		} catch {
			return false;
		}
	}));
}

test.describe('macro manager libraries', () => {
	test('imports a renamed Audacity 4.1 macro and exports its native document', async ({ page }) => {
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const manager = await openManager(page, editor);
		const steps = [{ command: 'command://trackedit/select-all', params: {} }, { macro: 'Other macro' },
			{ custom: 'unavailable-plug-in', data: { amount: 0.2 } }];
		await importNativeMacro(page, manager, 'Editorial pass', steps, 'from-audacity.txt');
		await expect(manager).toContainText('Other macro');
		await expect(manager.getByRole('status')).toContainText('unavailable-plug-in');
		const exportTrigger = manager.getByRole('button', { name: 'Export macro', exact: true });
		const firstFormat = page.getByRole('menuitem', { name: 'Audacity text macro (.txt)', exact: true });
		const format = page.getByRole('menuitem', { name: 'Audacity 4.1 macro (.aumacro)', exact: true });
		await exportTrigger.click();
		await expect(page.getByRole('menu', { name: 'Export macro', exact: true })).toBeVisible();
		await expect(firstFormat).toBeFocused();
		await exportTrigger.click();
		await expect(format).toBeHidden();
		await expect(exportTrigger).toBeFocused();
		await exportTrigger.press('Enter');
		await expect(firstFormat).toBeFocused();
		await exportTrigger.press('Space');
		await expect(format).toBeHidden();
		await expect(exportTrigger).toBeFocused();
		await exportTrigger.click();
		const downloading = page.waitForEvent('download');
		await format.click();
		const file = await downloading;
		expect(file.suggestedFilename()).toBe('Editorial-pass.aumacro');
		expect(JSON.parse(Buffer.from(await downloadBytes(file)).toString('utf8'))).toEqual({
			metadata: { fileVersion: '1.0' }, name: 'Editorial pass', steps,
		});
		await file.delete();
	});

	test('imports Audacity factory presets as editable macro settings and runs them', async ({ page, browserName }) => {
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		await importFiles(editor, [monoTone]);
		const manager = await openManager(page, editor);
		const effectCommand = symbol => `command://effects/apply/${encodeURIComponent(String(nativeEffectId(symbol)))}`;
		const defaults = { command: effectCommand('Echo'), params: { 'Use Preset': '<Factory Defaults>' } };
		const acoustic = { command: effectCommand('Reverb'), params: { Use_Preset: 'Factory Preset:Acoustic' } };
		await importNativeMacro(page, manager, 'Apply factory presets', [
			{ command: 'command://trackedit/select-all', params: {} }, defaults, acoustic,
			{ custom: 'importexport/export/audio', data: { format: 'wav', channels: 'Mono', fileName: 'Factory preset output' } },
		]);
		await manager.getByRole('button', { name: 'Export macro', exact: true }).click();
		const downloading = page.waitForEvent('download');
		await page.getByRole('menuitem', { name: 'Audacity 4.1 macro (.aumacro)', exact: true }).click();
		const document = await downloading;
		const { steps } = JSON.parse(Buffer.from(await downloadBytes(document)).toString('utf8'));
		expect(steps[1]).toEqual({ command: defaults.command, params: { Delay: '1', Decay: '0.5' } });
		expect(steps[2].command).toBe(acoustic.command);
		expect(steps[2].params).toMatchObject({ RoomSize: '50', Reverberance: '75', WetGain: '-14' });
		expect(steps[2].params).not.toHaveProperty('Use_Preset');
		await document.delete();
		const wav = await runMacroDownload(page, manager, 'Factory preset output.wav', browserName);
		const bytes = Buffer.from(await downloadBytes(wav));
		expect(bytes.subarray(8, 12).toString('ascii')).toBe('WAVE');
		const data = bytes.indexOf('data', 12, 'ascii');
		expect(bytes.subarray(data + 8).some(value => value !== 0)).toBe(true);
		await wav.delete();
	});

	test('runs nested Audacity 4.1 Select and Export Audio steps from the library', async ({ page, browserName }) => {
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		await importFiles(editor, [monoTone]);
		const manager = await openManager(page, editor);
		await importNativeMacro(page, manager, 'Select material', [{ custom: 'trackedit/select', data: { time: 'WholeProject', tracks: 'All' } }]);
		await importNativeMacro(page, manager, 'Deliver selection', [{ macro: 'Select material' }, {
			custom: 'importexport/export/audio', data: { format: 'wav', channels: 'Mono', encoding: 'PCM24', fileName: 'Audacity macro output' },
		}]);
		const file = await runMacroDownload(page, manager, 'Audacity macro output.wav', browserName);
		const bytes = Buffer.from(await downloadBytes(file));
		const format = bytes.indexOf('fmt ');
		expect(bytes.subarray(8, 12).toString('ascii')).toBe('WAVE');
		expect(bytes.readUInt16LE(format + 10)).toBe(1);
		expect(bytes.readUInt16LE(format + 22)).toBe(24);
		await file.delete();
	});

	test('runs an Audacity 4.1 project transition and Nyquist generator from the library', async ({ page }) => {
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const manager = await openManager(page, editor);
		const pluck = encodeURIComponent('Effect_Nyquist_David R.Sky_Pluck_/audacity/plug-ins/pluck.ny');
		await importNativeMacro(page, manager, 'Generate and deliver', [
			{ command: 'command://project/new', params: {} },
			{ command: 'command://trackedit/select-track', params: { trackIndex: 0 } },
			{ command: `command://effects/apply/${pluck}`, params: { PITCH: '72', FADE: 'Gradual', DUR: '0.125' } },
			{ custom: 'importexport/export/audio', data: { format: 'wav', channels: 'Mono', fileName: 'Pluck' } },
		]);
		const downloading = page.waitForEvent('download');
		await manager.getByRole('button', { name: 'Run macro', exact: true }).click();
		const file = await downloading;
		expect(file.suggestedFilename()).toBe('Pluck.wav');
		const bytes = Buffer.from(await downloadBytes(file));
		const data = bytes.indexOf('data', 12, 'ascii');
		expect(bytes.readUInt32LE(data + 4)).toBeGreaterThan(0);
		expect(bytes.subarray(data + 8).some(value => value !== 0)).toBe(true);
		await file.delete();
	});

	test('Audacity 4.1 cloud project macro renews a link and keeps downloaded audio blocks', async ({ page, browserName }) => {
		const amplitudes = [0.25, -0.5, 0.125];
		const blockFrames = 1600, frames = blockFrames * amplitudes.length, sampleRate = 48000, projectId = '123',
			snapshotId = 'a4d5e989-afa3-4f06-997e-c72844e20a18';
		const source = createAudioSource({ id: 'source', storageKey: 'source', channelCount: 1, frameCount: frames, sampleRate });
		const clip = createAudioClip({ id: 'clip', title: 'Snapshot tone', sourceId: source.id, durationFrames: frames, sourceDurationFrames: frames });
		const track = createAudioTrack({ id: 'track', name: 'Snapshot tone', clipIds: [clip.id] });
		const project = createCurrentAudioEditorProject({ id: 'project', sampleRate, sources: [source], clips: [clip], tracks: [track] });
		const tree = createAup4ProjectDocument(project, new Map([['source:0', amplitudes.map((_, index) => ({
			blockId: 42 + index, start: blockFrames * index, sampleCount: blockFrames,
		}))]]));
		const { dictionary, document } = encodeAudacityBinaryXml(tree);
		const runtime = await loadWavPackWasm(await readFile(new URL('../../src/common/editor/wavpack/wavpack.wasm', import.meta.url)));
		const blocks = await Promise.all(amplitudes.map(async (amplitude, index) => {
			const pcm = new Uint8Array(new Float32Array(blockFrames).fill(amplitude).buffer);
			const hash = await nativeCloudHash(42 + index, pcm);
			const compressed = runtime.encode(pcm, { frames: blockFrames, channelCount: 1, sampleRate,
				maximumOutputBytes: maximumWavPackPayloadBytes(blockFrames, 1) });
			return { index, hash, body: Buffer.from(tagNativeCloudBlock(new Uint8Array(compressed), 42 + index, hash)) };
		}));
		const metadata = Buffer.from(nativeCloudMetadata(dictionary, document));
		const calls = [];
		let planCount = 0;
		await page.route('**/api/audiocom/library?*', route => {
			const request = route.request();
			expect(request.headers()['x-audiocom-api-origin']).toBe('https://api.audio.com');
			expect(new URL(request.url()).searchParams.get('audioId')).toBe('512');
			calls.push('audio');
			return route.fulfill({ contentType: 'application/octet-stream',
				headers: { 'Content-Disposition': "attachment; filename*=UTF-8''Cloud%20recording.wav" }, body: monoTone.buffer });
		});
		await page.route('**/api/audiocom/projects?*', route => {
			const request = route.request();
			expect(request.headers()['x-audiocom-api-origin']).toBe('https://api.audio.com');
			const params = new URL(request.url()).searchParams;
			if (params.get('phase') === 'download') {
				expect(params.get('project')).toBe(projectId);
				expect(params.get('snapshot')).toBe(snapshotId);
				const generation = ++planCount === 1 ? 'original' : 'renewed';
				calls.push(generation);
				const inventory = generation === 'original' ? blocks : [...blocks].reverse();
				return route.fulfill({ json: { data: { name: 'Cloud revision', snapshotId,
					metadataUrl: `https://storage.example/${generation}/metadata`, blocks: inventory.map(({ index, hash }) => ({
						url: `https://storage.example/${generation}/${index}`, hash,
					})) } } });
			}
			const part = new URL(params.get('url')).pathname;
			calls.push(part);
			if (part === '/original/1') return route.fulfill({ status: 410, json: { error: { code: 'project_download_link_unavailable' } } });
			return route.fulfill({ contentType: 'application/octet-stream',
				body: params.get('kind') === 'metadata' ? metadata : blocks[Number(part.split('/').at(-1))].body });
		});
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const manager = await openManager(page, editor);
		await importNativeMacro(page, manager, 'Cloud open', [
			{ command: 'command://project/open-cloud-audio-file', params: { audioId: '512' } },
			{ command: 'command://project/open-cloud', params: { projectId, snapshotId } },
			{ custom: 'importexport/export/audio', data: { format: 'wav', channels: 'Mono', fileName: 'Restored revision' } },
		]);
		const file = await runMacroDownload(page, manager, 'Restored revision.wav', browserName);
		expect(calls).toEqual(['audio', 'original', '/original/metadata', '/original/0', '/original/1', 'renewed', '/renewed/1', '/renewed/2']);
		const delivered = Buffer.from(await downloadBytes(file));
		const data = delivered.indexOf('data', 12, 'ascii');
		expect(delivered.readUInt32LE(data + 4)).toBe(frames * 2);
		for (const [index, amplitude] of amplitudes.entries()) {
			const centerPanSample = Math.round(amplitude * Math.SQRT1_2 * 32767);
			expect(delivered.readInt16LE(data + 8 + (index * blockFrames + 100) * 2)).toBeCloseTo(centerPanSample, -1);
		}
		await file.delete();
	});

	test('authors Audacity 4.1 command and reference steps from the existing step picker', async ({ page }) => {
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const manager = await openManager(page, editor);
		await importNativeMacro(page, manager, 'Referenced edit', [{ command: 'command://trackedit/select-all', params: {} }]);
		await importNativeMacro(page, manager, 'New edit', []);
		for (const name of ['Run macro Referenced edit', 'Export WAV (Audacity 4.1)']) {
			await manager.getByRole('button', { name: 'Add effect', exact: true }).click();
			await page.getByRole('searchbox', { name: 'Search effects' }).fill(name);
			await page.getByRole('menuitem', { name, exact: true }).click();
		}
		await expect(manager.getByRole('row', { name: 'Referenced edit', exact: true })).toBeVisible();
		await manager.getByRole('row', { name: 'importexport/export/audio', exact: true }).getByRole('button', { name: 'Select effect' }).click();
		const settings = page.getByRole('dialog', { name: 'importexport/export/audio', exact: true });
		const step = settings.getByRole('textbox', { name: 'Audacity step (JSON)' });
		await expect(step).toHaveValue(/"format": "wav"/u);
		const saved = await step.inputValue();
		await step.fill('{}');
		await step.blur();
		await expect(settings.getByRole('alert')).toHaveText('An Audacity macro step must have one command, macro reference, or custom identifier.');
		await step.fill(saved);
		await step.blur();
		await expect(settings.getByRole('alert')).toHaveCount(0);
	});

	test('loads its layout styles when the menu opens the dialog', async ({ page }) => {
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		expect(await macrosPaletteStyleLoaded(page)).toBe(false);

		const manager = await openManager(page, editor);
		await expect.poll(() => macrosPaletteStyleLoaded(page)).toBe(true);
		await expect(manager.locator('.audio-editor-macros-palette__content')).toHaveCSS('display', 'grid');
		await expect(manager.locator('.audio-editor-macros-palette__content')).toHaveCSS('grid-template-columns', /^240px /u);
		await expect(manager.locator('[data-macro-id][aria-current="true"]')).toHaveCSS('min-height', '40px');
	});

	test('Tools > Macros lists the saved macros instead of fixed placeholders', async ({ page }) => {
		const errors = collectClientErrors(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		const manager = await openManager(page, editor);
		await expect(manager.locator('[data-macro-id]')).toHaveText(['Restoration', 'Fade ends']);
		await closeDialog(manager);
		await editor.getByRole('menubar', { name: 'Application menu' })
			.getByRole('menuitem', { name: 'Tools', exact: true }).click();
		const macrosItem = page.getByRole('menu', { name: 'Tools', exact: true })
			.getByRole('menuitem', { name: 'Macros', exact: true });
		await macrosItem.press('ArrowRight');
		const macros = macrosItem.getByRole('menu');
		await expect(macros).toBeVisible();

		await expect(macros.getByRole('menuitem')).toHaveCount(2);
		await expect(macros.getByRole('menuitem', { name: /^Restoration(?:\s|—)/u })).toBeDisabled();
		await expect(macros.getByRole('menuitem', { name: 'Fade ends', exact: true })).toBeEnabled();
		await expect(macros.getByRole('menuitem', { name: 'Apply macro', exact: true })).toHaveCount(0);
		await expect(macros.getByRole('menuitem', { name: 'MP3 conversion', exact: true })).toHaveCount(0);
		expect(errors).toEqual([]);
	});

	test('default macros are selected and edited in place, and deleted defaults stay deleted', async ({ page }) => {
		// Include both full reloads alongside the library editing operations.
		test.setTimeout(60_000);
		const errors = collectClientErrors(page);
		let editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		let manager = await openManager(page, editor);
		const macros = () => manager.locator('[data-macro-list]');
		await expect(macros().getByRole('button')).toHaveText(['Restoration', 'Fade ends']);
		await expect(manager.locator('[data-macro-templates]')).toHaveCount(0);
		await expect(manager.getByRole('heading', { name: 'Built-in templates', exact: true })).toHaveCount(0);

		await macros().getByRole('button', { name: 'Fade ends', exact: true }).click();
		await expect(manager.getByLabel('Macro name', { exact: true })).toHaveValue('Fade ends');
		await expect(manager.locator('.effect-slot__name-text')).toHaveText(FADE_STEPS);
		await macros().getByRole('button', { name: 'Restoration', exact: true }).click();
		await expect(manager.locator('.effect-slot__name-text')).toHaveText([
			'Click Removal', 'Noise Reduction', 'Filter Curve EQ',
		]);
		await macros().getByRole('button', { name: 'Fade ends', exact: true }).click();
		await expect(macros().getByRole('button')).toHaveText(['Restoration', 'Fade ends']);
		await commitInput(manager.getByLabel('Macro name', { exact: true }), 'My fades');
		await expect(macros().getByRole('button')).toHaveText(['Restoration', 'My fades']);
		await macros().getByRole('button', { name: 'Restoration', exact: true }).click();
		await manager.getByRole('button', { name: 'Delete macro', exact: true }).click();
		await expect(macros().getByRole('button')).toHaveText(['My fades']);

		await page.reload();
		editor = await waitForEditor(page);
		manager = await openManager(page, editor);
		await expect(macros().getByRole('button')).toHaveText(['My fades']);
		await expect(manager.getByLabel('Macro name', { exact: true })).toHaveValue('My fades');
		await expect(manager.locator('.effect-slot__name-text')).toHaveText(FADE_STEPS);
		await manager.getByRole('button', { name: 'Delete macro', exact: true }).click();
		await expect(manager.locator('[data-macro-library-empty]')).toBeVisible();
		await expect(manager.getByRole('button', { name: 'Delete macro', exact: true })).toBeDisabled();

		await page.reload();
		editor = await waitForEditor(page);
		manager = await openManager(page, editor);
		await expect(manager.locator('[data-macro-library-empty]')).toBeVisible();
		await expect(manager.locator('[data-macro-id]')).toHaveCount(0);
		expect(errors).toEqual([]);
	});

	test('programs use the same icon actions for creation, file sharing, and deletion', async ({ page }, testInfo) => {
		const errors = collectClientErrors(page);
		let editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		let manager = await openManager(page, editor);
		const programs = () => manager.locator('[data-macro-programs]');
		const actions = () => programs().locator('header').getByRole('button');
		await expect(actions()).toHaveCount(4);
		for (const label of ['New program', 'Import program', 'Export program', 'Delete program']) {
			const button = programs().locator('header').getByRole('button', { name: label, exact: true });
			await expect(button).toBeVisible();
			await expect(button.locator('.icon[aria-hidden="true"]')).toHaveCount(1);
		}
		await expect(programs().getByRole('button', { name: 'New program', exact: true })).toHaveCount(1);
		await expect(programs().getByRole('button', { name: 'Export program', exact: true })).toBeDisabled();
		await expect(programs().getByRole('button', { name: 'Delete program', exact: true })).toBeDisabled();
		await programs().getByRole('button', { name: 'New program', exact: true }).click();
		await expect(manager.getByLabel('Program name', { exact: true })).toHaveValue('New program');
		await commitInput(manager.getByLabel('Program name', { exact: true }), 'My program');
		const source = "sound.log.info('my program');";
		await manager.getByRole('textbox', { name: 'Program', exact: true }).fill(source);
		await expect(programs().locator('[data-macro-script-id]')).toHaveText(['My program']);
		await capturePassingScreenshot(manager, { path: testInfo.outputPath('macro-manager-program-actions.png') });

		const [download] = await Promise.all([
			page.waitForEvent('download'),
			programs().getByRole('button', { name: 'Export program', exact: true }).click(),
		]);
		expect(download.suggestedFilename()).toBe('My-program.soundscapemacro');
		const downloadPath = await download.path();
		expect(downloadPath).not.toBeNull();
		const exported = JSON.parse(await readFile(downloadPath, 'utf8'));
		expect(exported).toMatchObject({ kind: 'script', name: 'My program', source });

		await programs().getByRole('button', { name: 'Delete program', exact: true }).click();
		await expect(programs().locator('[data-macro-script-id]')).toHaveCount(0);
		await expect(manager.locator('[data-macro-script-source]')).toHaveCount(0);
		await expect(programs().getByRole('button', { name: 'Delete program', exact: true })).toBeDisabled();
		await expect(manager.locator('[data-macro-id]')).toHaveText(['Restoration', 'Fade ends']);
		const [fileChooser] = await Promise.all([
			page.waitForEvent('filechooser'),
			programs().getByRole('button', { name: 'Import program', exact: true }).click(),
		]);
		await fileChooser.setFiles({
			name: 'My-program.soundscapemacro',
			mimeType: 'application/json',
			buffer: Buffer.from(`\uFEFF${JSON.stringify(exported)}`, 'utf16le'),
		});
		await expect(manager.getByLabel('Program name', { exact: true })).toHaveValue('My program');
		await expect(manager.getByRole('textbox', { name: 'Program', exact: true })).toHaveValue(source);
		await expect(programs().locator('[data-macro-script-id]')).toHaveCount(1);
		await expect(programs().locator('[data-macro-script-id]')).toHaveAttribute('data-macro-script-trust', 'imported-untrusted');
		await programs().getByRole('button', { name: 'Delete program', exact: true }).click();

		await page.reload();
		editor = await waitForEditor(page);
		manager = await openManager(page, editor);
		await expect(programs().locator('[data-macro-script-id]')).toHaveCount(0);
		await expect(programs().getByRole('button', { name: 'Delete program', exact: true })).toBeDisabled();
		expect(errors).toEqual([]);
	});
});
