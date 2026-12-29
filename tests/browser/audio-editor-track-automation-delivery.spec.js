/* SPDX-License-Identifier: AGPL-3.0-only */

import { createWavFixture, expect, test } from './audio-editor-test-fixtures.js';
import {
	bootEditor,

	clipByName,
	collectClientErrors,
	disableNativeSavePicker,
	importFiles,
	openExportDialog,
	readDownloadBytes,
	registerAudioEditorHooks,
	waitForEditor,
	waitForProjectActivation,
} from './audio-editor-test-helpers.js';
import { chooseExportFormat } from './helpers/export-format-selection.js';
import { exportSamples } from './helpers/round2-audio-export.js';
import { chooseTrackMenuAction } from './helpers/track-menu.js';
import { createSoundscaperProject } from '../../src/soundscaper/editor-project.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../../src/common/editor/project-media-factory.ts';
import { createProjectStore } from '../../src/common/editor/storage.js';
import { exportScapeProject } from '../../src/common/editor/scape-project.js';
import { compileAutomationLaneEventsV21 } from '../../src/common/editor/engine/automation-lane-scheduler-v21.ts';
import { stripParameterDescriptor } from '../../src/common/editor/effect-parameter-descriptors.ts';
import { createFixtureArray } from '../helpers/generated-fixture-arrays.ts';

const TONE_AMPLITUDE = 0.25;
const RAMP_END_GAIN = 0.2;

test.describe('Soundscaper track automation delivery', () => {
	registerAudioEditorHooks();

	test('renders a UI-authored gain ramp into the downloaded WAV after reload', async ({ page }) => {
		test.setTimeout(90_000);
		await disableNativeSavePicker(page);
		const errors = collectClientErrors(page);
		const tone = createWavFixture({
			name: 'automation-delivery-tone.wav',
			frequency: 400,
			duration: 1,
			channelCount: 1,
			channelAmplitudes: [TONE_AMPLITUDE],
		});
		let editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		await importFiles(editor, [tone]);
		let row = clipByName(editor, tone.name).locator('xpath=ancestor::div[@data-track-row]');

		await chooseTrackMenuAction(page, editor, row, 'Add automation');
		let overlay = row.locator('[data-track-automation-overlay]');
		const curve = overlay.locator('[data-automation-insert-point]').first();
		await curve.focus();
		await page.keyboard.press('i');
		let points = overlay.locator('[data-automation-point-id]');
		await expect(points).toHaveCount(2);
		for (let step = 0; step < 8; step += 1) {
			await points.last().press('Shift+ArrowDown');
		}
		await expect(points.last()).toHaveAttribute('aria-valuenow', String(RAMP_END_GAIN));
		await expect(editor.locator('[data-save-state]')).toHaveAttribute('data-state', 'saved', {
			timeout: 15_000,
		});

		const projectId = await editor.getAttribute('data-project-id');
		expect(projectId).toBeTruthy();
		await page.reload();
		editor = await waitForEditor(page);
		await expect(editor).toHaveAttribute('data-project-id', projectId);
		row = clipByName(editor, tone.name).locator('xpath=ancestor::div[@data-track-row]');
		await chooseTrackMenuAction(page, editor, row, 'Add automation');
		overlay = row.locator('[data-track-automation-overlay]');
		points = overlay.locator('[data-automation-point-id]');
		await expect(points).toHaveCount(2);
		await expect(points.last()).toHaveAttribute('aria-valuenow', String(RAMP_END_GAIN));

		const dialog = await openExportDialog(page, editor);
		await chooseExportFormat(page, dialog, 'WAV');
		await dialog.getByRole('button', { name: 'Export', exact: true }).click();
		const download = dialog.locator('[data-export-download]');
		await expect(download).toBeVisible({ timeout: 20_000 });
		const probe = await decodeRmsWindows(page, await readDownloadBytes(page, download));

		expect(probe.duration).toBeCloseTo(1, 3);
		expect(probe.channelCount).toBe(2);
		expect(probe.earlyRms).toBeGreaterThan(probe.lateRms);
		const earlyStartGain = 1 - 0.8 * 0.05 / 0.5;
		const earlyEndGain = 1 - 0.8 * 0.2 / 0.5;
		const earlyGainRms = Math.sqrt((earlyStartGain ** 2
			+ earlyStartGain * earlyEndGain + earlyEndGain ** 2) / 3);
		expect(probe.lateRms / probe.earlyRms)
			.toBeCloseTo(RAMP_END_GAIN / earlyGainRms, 2);
		// Center-panning the mono tone into stereo applies equal-power sqrt(1/2)
		// channel gain; the tone itself contributes the other RMS sqrt(1/2).
		expect(probe.lateRms).toBeCloseTo(TONE_AMPLITUDE * RAMP_END_GAIN / 2, 3);
		expect(errors).toEqual([]);
	});

	test('plays and exports a dense authored gain lane beyond one event batch', async ({ page }) => {
		test.setTimeout(60_000);
		const errors = collectClientErrors(page);
		const { blob, project } = await denseAutomationArchive();
		await disableNativeSavePicker(page);
		const editor = await bootEditor(page, '/embed/en/', { showProjectBin: false });
		await editor.locator('[data-aup4-input]').setInputFiles({ name: 'Dense automation.sscape', mimeType: 'application/zip',
			buffer: Buffer.from(await blob.arrayBuffer()) });
		await expect(editor).toHaveAttribute('data-project-id', project.id, { timeout: 30_000 });
		await waitForProjectActivation(editor);
		const timecode = editor.getByRole('group', { name: 'Playhead', exact: true }).locator('.timecode__display');
		await expect(timecode).toHaveText('00h00m00.00s');
		const playhead = editor.getByRole('slider', { name: 'Playhead', exact: true });
		await expect(playhead).toHaveAttribute('aria-valuenow', '0');
		await editor.getByRole('button', { name: 'Play', exact: true }).click();
		await expect(editor.getByRole('button', { name: 'Pause', exact: true })).toBeVisible({ timeout: 15_000 });
		await expect.poll(async () => Number(await playhead.getAttribute('aria-valuenow')),
			{ message: 'the playback frame advances from the start of the lane' }).toBeGreaterThan(0);
		await editor.getByRole('button', { name: 'Stop', exact: true }).click();
		const samples = await exportSamples(page, editor);
		const centre = TONE_AMPLITUDE * Math.SQRT1_2;
		expect(samples[480]).toBeCloseTo(centre * .9, 3);
		expect(samples[960]).toBeCloseTo(centre * .1, 3);
		expect(samples[480 * 1001]).toBeCloseTo(centre * .9, 3);
		expect(samples[480 * 1002]).toBeCloseTo(centre * .1, 3);
		expect(errors).toEqual([]);
	});
});

async function denseAutomationArchive() {
	const source = createAudioSource({ id: 'dense-audio', name: 'Dense automation', sampleRate: 48_000,
		frameCount: 504_000, channelCount: 1 });
	const address = { kind: 'strip', strip: { kind: 'track', id: 'dense-track' }, parameterId: 'gain' };
	const lane = { id: 'dense-gain', address, timebase: 'absolute-samples',
		points: createFixtureArray(1_025, index => ({ id: `point-${index}`, position: index * 480, value: index % 2 ? .9 : .1 })),
		segments: createFixtureArray(1_024, () => ({ kind: 'eased' })) };
	expect(() => compileAutomationLaneEventsV21(lane, { fromFrame: 0, toFrame: source.frameCount,
		sampleRate: source.sampleRate, descriptor: stripParameterDescriptor(address) })).toThrow(/16384-event ceiling/u);
	const project = createSoundscaperProject({ id: 'dense-automation-project', sources: [source],
		tracks: [createAudioTrack({ id: 'dense-track', clipIds: ['dense-clip'] })],
		clips: [createAudioClip({ id: 'dense-clip', sourceId: source.id, sourceDurationFrames: source.frameCount,
			durationFrames: source.frameCount })], automationLanes: [lane] });
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: crypto.randomUUID() });
	try {
		const writer = await store.beginSourceWrite(source.storageKey, source);
		for (let frame = 0; frame < source.frameCount; frame += source.chunkFrames) {
			await writer.write([new Float32Array(Math.min(source.chunkFrames, source.frameCount - frame)).fill(TONE_AMPLITUDE)]);
		}
		await writer.commit();
		return { project, blob: (await exportScapeProject(project, store)).blob };
	} finally { await store.close(); }
}

async function decodeRmsWindows(page, bytes) {
	return page.evaluate(async (values) => {
		const context = new AudioContext({ sampleRate: 48_000 });
		try {
			const audio = await context.decodeAudioData(Uint8Array.from(values).buffer);
			const rms = (startSeconds, endSeconds) => {
				const start = Math.round(startSeconds * audio.sampleRate);
				const end = Math.min(audio.length, Math.round(endSeconds * audio.sampleRate));
				let energy = 0;
				let samples = 0;
				for (let channel = 0; channel < audio.numberOfChannels; channel += 1) {
					const data = audio.getChannelData(channel);
					for (let frame = start; frame < end; frame += 1) {
						energy += data[frame] ** 2;
						samples += 1;
					}
				}
				return Math.sqrt(energy / samples);
			};
			return {
				channelCount: audio.numberOfChannels,
				duration: audio.duration,
				earlyRms: rms(0.05, 0.2),
				lateRms: rms(0.7, 0.9),
			};
		} finally {
			await context.close();
		}
	}, Array.from(bytes));
}
