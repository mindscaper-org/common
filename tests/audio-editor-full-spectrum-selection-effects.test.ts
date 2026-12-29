/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { effectMacroStepTypes } from '../src/common/editor/effect-macro-steps.ts';
import { matchEqPreviewReports } from '../src/common/editor/first-party-effects/match-eq/preview-contract.ts';
import { phaseCorrectionPreviewReports } from '../src/common/editor/first-party-effects/phase-correction/preview-contract.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { audioRenderCustody } from './helpers/audio-render-custody.ts';
import { clipboardDocument, clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const SAMPLE_RATE = 48_000;
const DURATION_FRAMES = SAMPLE_RATE / 4;
const FULL_BAND = { minimumFrequency: 0, maximumFrequency: SAMPLE_RATE / 2 };
const TRACKS = [{ id: 'low-rate', sampleRate: 32_000 }, { id: 'high-rate', sampleRate: 96_000 }];

async function openMixedRates(context: Parameters<typeof audioRenderCustody>[0]) {
	const custody = await audioRenderCustody(context);
	const sources = TRACKS.map(({ id, sampleRate }) => createAudioSource({ id: `source-${id}`, sampleRate,
		frameCount: sampleRate / 4, channelCount: 2 }));
	const clips = sources.map(source => createAudioClip({ id: `clip-${source.id}`, sourceId: source.id,
		durationFrames: DURATION_FRAMES, sourceDurationFrames: source.frameCount }));
	const tracks = TRACKS.map(({ id }, index) => createAudioTrack({ id, name: id, clipIds: [clips[index]!.id] }));
	const audio = new Map(sources.map((source, index) => {
		let seed = 19 + index;
		const left = createFixtureSamples(source.frameCount, () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
			return seed / 2 ** 34;
		});
		const delay = source.sampleRate / 4_000;
		return [source.id, [left, left.map((_, frame) => left[frame - delay] ?? 0)]];
	}));
	await custody.open(createSoundscaperProject({ id: 'mixed-rates', sampleRate: SAMPLE_RATE, sources, clips, tracks }), audio);
	return custody;
}

for (const type of ['match-eq', 'automatic-phase-correction'] as const) test(`${type} reuses full-spectrum Preview and Apply for a full-band box on mixed-rate media`, async context => {
	const { controller, store } = await openMixedRates(context);
	const trackIds = TRACKS.map(track => track.id);
	const select = (ids: string[] = trackIds) => controller.actions.timeline.setExactSelection(0, DURATION_FRAMES,
		{ trackIds: ids, frequencyRange: null });
	let params = {};
	if (type === 'match-eq') {
		select([trackIds[0]!]);
		const referenceRequest = { type, matchEq: { captureReference: true } };
		const reference = matchEqPreviewReports(await controller.actions.effects.previewSelection(referenceRequest));
		assert.equal(reference?.[0]?.analysis.profile.sampleRate, SAMPLE_RATE);
		assert.deepEqual(controller.actions.spectral.boxSelect(FULL_BAND)?.frequencyRange, FULL_BAND);
		assert.deepEqual(matchEqPreviewReports(await controller.actions.effects.previewSelection(referenceRequest)), reference);
		params = { reference: reference?.[0]?.analysis.profile };
	}
	const preview = type === 'match-eq'
		? async () => matchEqPreviewReports(await controller.actions.effects.previewSelection({ type, params, matchEq: { analyzeOnly: true } }))
		: async () => phaseCorrectionPreviewReports(await controller.actions.effects.previewSelection({ type, phaseCorrection: { analyzeOnly: true } }));
	select();
	const expectedPreview = await preview();
	assert.deepEqual(expectedPreview?.map(report => report.sampleRate), [SAMPLE_RATE, SAMPLE_RATE]);
	const apply = async () => {
		await controller.actions.effects.applySelection({ type, params });
		const project = clipboardProject(controller.project);
		return Promise.all(trackIds.map(async id => {
			const track = project.tracks.find(track => track.id === id);
			assert.ok(track?.type === 'audio');
			const clip = project.clips.find(clip => clip.id === track.clipIds[0]);
			assert.ok(clip?.kind === 'audio');
			const source = project.sources.find(source => source.id === clip.sourceId);
			assert.ok(source?.kind === 'audio');
			assert.equal(source.sampleRate, SAMPLE_RATE);
			assert.notEqual(source.id, `source-${id}`);
			return readCustodyPcm(store, source);
		}));
	};
	const expectedPcm = await apply();
	controller.actions.edit.undo();
	select([trackIds[0]!]);
	const frequencyError = /requires a full-spectrum/u;
	for (const partialBand of [{ minimumFrequency: 0, maximumFrequency: 16_000 }, { ...FULL_BAND, minimumFrequency: 1 }]) {
		controller.actions.spectral.boxSelect(partialBand);
		const before = controller.project;
		await assert.rejects(preview(), frequencyError);
		await assert.rejects(controller.actions.effects.applySelection({ type, params }), frequencyError);
		assert.deepEqual(controller.project, before);
	}
	select();
	assert.deepEqual(controller.actions.spectral.boxSelect(FULL_BAND)?.frequencyRange, FULL_BAND);
	assert.deepEqual(await preview(), expectedPreview);
	assert.deepEqual(clipboardProject(controller.project).selection?.frequencyRange, FULL_BAND);
	assert.deepEqual(await apply(), expectedPcm);
	assert.deepEqual(clipboardProject(controller.project).selection?.frequencyRange, FULL_BAND);
});

for (const type of ['match-eq', 'automatic-phase-correction'] as const) test(`saved ${type} macro uses the original time selection for a full-band box`, async context => {
	const { controller, store } = await openMixedRates(context);
	assert.ok(effectMacroStepTypes().includes(type), 'the step is offered in the Macro Manager picker');
	const trackIds = TRACKS.map(track => track.id);
	const select = (ids: string[] = trackIds) => controller.actions.timeline.setExactSelection(0, DURATION_FRAMES,
		{ trackIds: ids, frequencyRange: null });
	let params = {};
	if (type === 'match-eq') {
		select([trackIds[0]!]);
		const reports = matchEqPreviewReports(await controller.actions.effects.previewSelection({ type, matchEq: { captureReference: true } }));
		assert.equal(reports?.[0]?.analysis.profile.sampleRate, SAMPLE_RATE);
		params = { reference: reports?.[0]?.analysis.profile };
	}
	const saved = controller.actions.macros.library.save({ name: 'Selection processing', effects: [
		...(type === 'match-eq' ? [] : [{ type: 'audacity-invert' }]), { type, params },
	] });
	assert.equal(saved.effects.at(-1)?.type, type);
	const run = () => controller.actions.macros.run({ name: saved.name, effects: saved.effects });
	const readOutput = async () => {
		const project = clipboardProject(controller.project);
		return Promise.all(TRACKS.map(async ({ id }) => {
			const track = project.tracks.find(track => track.id === id);
			assert.ok(track?.type === 'audio');
			const clip = project.clips.find(clip => clip.id === track.clipIds[0]);
			assert.ok(clip?.kind === 'audio');
			const source = project.sources.find(source => source.id === clip.sourceId);
			assert.ok(source?.kind === 'audio');
			assert.equal(source.sampleRate, SAMPLE_RATE);
			assert.notEqual(source.id, `source-${id}`);
			return readCustodyPcm(store, source);
		}));
	};
	select();
	const original = clipboardDocument(clipboardProject(controller.project));
	assert.equal(await run(), true);
	const expected = await readOutput();
	controller.actions.edit.undo();
	assert.deepEqual(clipboardDocument(clipboardProject(controller.project)), original);
	for (const partialBand of [{ ...FULL_BAND, maximumFrequency: 16_000 }, { ...FULL_BAND, minimumFrequency: 1 }]) {
		select();
		controller.actions.spectral.boxSelect(partialBand);
		await assert.rejects(run(), /requires a full-spectrum/u);
		assert.deepEqual(clipboardDocument(clipboardProject(controller.project)), original);
	}
	select();
	assert.deepEqual(controller.actions.spectral.boxSelect(FULL_BAND)?.frequencyRange, FULL_BAND);
	assert.equal(await run(), true);
	assert.deepEqual(await readOutput(), expected);
	assert.deepEqual(clipboardProject(controller.project).selection?.frequencyRange, FULL_BAND);
	controller.actions.edit.undo();
	assert.deepEqual(clipboardDocument(clipboardProject(controller.project)), original);
});

test('a saved phase correction macro uses a short native source selection with a timeline frequency box', async context => {
	const { controller, store } = await openMixedRates(context);
	const clipId = 'clip-source-low-rate';
	const selection = { clipId, startFrame: 320, endFrame: 3520 };
	const select = () => controller.actions.timeline.setExactSelection(0, DURATION_FRAMES,
		{ trackIds: [TRACKS[0]!.id], frequencyRange: null });
	const saved = controller.actions.macros.library.save({ name: 'Source phase', effects: [{ type: 'automatic-phase-correction' }] });
	const run = () => controller.actions.macros.run({ name: saved.name, effects: saved.effects });
	const original = clipboardProject(controller.project);
	const originalSource = original.sources.find(source => source.id === 'source-low-rate');
	assert.ok(originalSource?.kind === 'audio');
	const readOutput = async () => {
		const project = clipboardProject(controller.project);
		const clip = project.clips.find(clip => clip.id === clipId);
		assert.ok(clip?.kind === 'audio');
		const source = project.sources.find(source => source.id === clip.sourceId);
		assert.ok(source?.kind === 'audio');
		assert.notEqual(source.id, originalSource.id);
		assert.equal(source.sampleRate, originalSource.sampleRate);
		assert.equal(source.frameCount, originalSource.frameCount);
		return readCustodyPcm(store, source);
	};
	select();
	controller.actions.effects.setSourceSelection(selection);
	assert.equal(await run(), true);
	const expected = await readOutput();
	const input = await readCustodyPcm(store, originalSource);
	for (const [channel, originalChannel] of input.entries()) {
		assert.deepEqual(expected[channel]?.subarray(0, selection.startFrame), originalChannel.subarray(0, selection.startFrame));
		assert.deepEqual(expected[channel]?.subarray(selection.endFrame), originalChannel.subarray(selection.endFrame));
	}
	controller.actions.edit.undo();
	select();
	controller.actions.spectral.boxSelect(FULL_BAND);
	controller.actions.effects.setSourceSelection(selection);
	assert.equal(await run(), true);
	assert.deepEqual(await readOutput(), expected);
	controller.actions.edit.undo();
	assert.deepEqual(clipboardDocument(clipboardProject(controller.project)), clipboardDocument(original));
});
