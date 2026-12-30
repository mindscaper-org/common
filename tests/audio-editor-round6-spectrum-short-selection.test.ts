/* SPDX-License-Identifier: AGPL-3.0-only */

import { GERMAN_COPY } from './helpers/translation-catalogs.ts';

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioAnalysisService, type AnalysisDependencies, type AnalysisState } from '../src/common/editor/controller/analysis/analysis-service.ts';
import { EditorProjectGeneration } from '../src/common/editor/controller/shared/lifecycle.ts';
import { calculateAudioAnalysisReport } from '../src/common/editor/audio-analysis-report-worker-runtime.ts';
import { analyzeAudioChannels } from '../src/common/editor/analysis.js';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { localizedErrorMessage } from '../src/common/i18n/presentation-message.ts';
import { createFixtureArray, createFixtureSamples } from './helpers/generated-fixture-arrays.ts';
import { createReadyEditorControllerLifetime } from './helpers/editor-controller-lifetime-fixture.ts';

function fixture(frames: number, copy = ENGLISH_COPY, renderedFrames = frames) {
	const sampleRate = 48_000;
	const channels = createFixtureArray(2, () => createFixtureSamples(renderedFrames, (frame) => 0.5 * Math.sin(2 * Math.PI * 750 * frame / sampleRate)));
	const source = createAudioSource({ id: 'source', storageKey: 'source', name: 'Recording',
		sampleRate, channelCount: 2, frameCount: frames });
	const clip = createAudioClip({ id: 'clip', sourceId: source.id, title: 'Recording',
		timelineStartFrame: 0, durationFrames: frames, sourceStartFrame: 0, sourceDurationFrames: frames });
	const project = createSoundscaperProject({ id: 'spectrum', title: 'Spectrum', now: '2026-10-09T00:00:00.000Z',
		sources: [source], clips: [clip], tracks: [createAudioTrack({ id: 'track', name: 'Recording', clipIds: [clip.id] })] });
	const lifetime = createReadyEditorControllerLifetime();
	const generation = new EditorProjectGeneration(); generation.activate(project.id);
	const state: AnalysisState = { lastAnalysisRequest: { type: 'levels', scope: 'master' } };
	const errors: unknown[] = [];
	const shown: unknown[] = [];
	const processing: boolean[] = [];
	let analyses = 0;
	let reportJobs = 0;
	const range = { startFrame: 0, endFrame: frames };
	const dependencies: AnalysisDependencies = {
		lifetime, state, copy,
		captureProject: () => generation.capture(project.id), assertProject: token => generation.assertCurrent(token),
		getProject: () => project, getSelectedTrackId: () => 'track', getRange: () => range,
		getActiveSelection: () => range, getSpectrumWindowSize: () => 2048,
		getContrastSelections: () => ({ foreground: null, background: null }), setContrastSelections() {},
		loadAnalysis: async () => null, saveAnalysis: async () => undefined,
		renderAudio: async () => ({ sampleRate, numberOfChannels: channels.length, length: renderedFrames,
			getChannelData: channel => channels[channel] }),
		analyzeChannels: async () => { analyses++; return analyzeAudioChannels(channels, sampleRate); },
		createVisuals: () => null,
		createSpecializedReport: async (kind, scope, requestedRange, input, rate, options) => {
			reportJobs++;
			return calculateAudioAnalysisReport({ kind, scope, range: requestedRange, channels: input, sampleRate: rate, options });
		},
		showAnalysis: (_result, _visuals, report) => { shown.push(report); },
		setProcessing: value => { processing.push(value); }, setStatus() {}, publish() {},
		handleError: error => { errors.push(error); },
	};
	return { service: createAudioAnalysisService(dependencies), state, errors, shown, processing,
		analyses: () => analyses, reportJobs: () => reportJobs };
}

test('short Plot Spectrum measures the selected audio at the requested transform size', async () => {
	const f = fixture(512);
	const report = await f.service.plotSpectrum();
	assert.partialDeepStrictEqual(report, { startFrame: 0, endFrame: 512, size: 2048, peak: { frequency: 750 } });
	assert.ok(report && typeof report === 'object' && 'peak' in report);
	const peak = report.peak as { db: number };
	assert.ok(Math.abs(peak.db - 20 * Math.log10(0.5)) < 0.001);
	assert.deepEqual(f.shown, [report]);
	assert.equal(f.analyses(), 0);
	assert.equal(f.reportJobs(), 1);
	assert.deepEqual(f.processing, [true, false]);
	assert.deepEqual(f.state.lastAnalysisRequest, { type: 'spectrum', scope: 'master', options: {} });
	assert.deepEqual(f.errors, []);
});

test('one full Plot Spectrum window keeps its exact calibration and repeat', async () => {
	const f = fixture(2048);
	const report = await f.service.plotSpectrum();
	assert.ok(report && typeof report === 'object' && 'peak' in report);
	const peak = report.peak as { frequency: number; db: number };
	assert.equal(peak.frequency, 750);
	assert.ok(Math.abs(peak.db - 20 * Math.log10(0.5)) < 0.001);
	assert.deepEqual(f.errors, []);
	assert.deepEqual(f.state.lastAnalysisRequest, { type: 'spectrum', scope: 'master', options: {} });
	assert.deepEqual(await f.service.repeatLast(), report);
	assert.equal(f.analyses(), 0, 'specialized repeat retains its report cache without unused levels');
});

test('short levels and clipping reports retain their ordinary valid analysis paths', async () => {
	const f = fixture(480);
	assert.ok(await f.service.run());
	assert.ok(await f.service.findClipping());
	assert.deepEqual(f.errors, []);
	assert.equal(f.analyses(), 1);
	assert.equal(f.reportJobs(), 1);
	assert.deepEqual(f.state.lastAnalysisRequest, { type: 'clipping', scope: 'master', options: {} });
});

test('empty Plot Spectrum still publishes a localized error in German', async () => {
	const f = fixture(480, GERMAN_COPY, 0);
	assert.equal(await f.service.plotSpectrum(), null);
	assert.ok(f.errors[0] instanceof RangeError);
	assert.match(f.errors[0].message, /Audiosignal ist leer/u);
	assert.deepEqual(localizedErrorMessage(f.errors[0]), { key: 'decodedAudioEmpty' });
	assert.equal(f.shown.length, 0);
	assert.equal(f.reportJobs(), 0);
});
