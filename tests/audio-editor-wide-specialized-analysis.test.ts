/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;
const frames = 4_096;
const spectrumFrames = 2_048;
const peakFrequency = 750;
const toneAmplitude = .5;

function spectrumRecording(channelCount: number) {
	const channels = createFixtureArray(channelCount, () => new Float32Array(frames));
	const last = channels[channelCount - 1];
	for (let frame = 0; frame < spectrumFrames; frame++) last[frame] = toneAmplitude * Math.sin(2 * Math.PI * peakFrequency * frame / sampleRate);
	last.fill(-1.25, 3_000, 3_005);
	channels[0].fill(1.5, 3_002, 3_004);
	return channels;
}

async function openWideRecording(context: TestContext, channels: readonly Float32Array[]) {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const channelCount = channels.length;
	const frameCount = channels[0].length;
	const project = createSoundscaperProject({
		id: `wide-analysis-${channelCount}`, sampleRate, masterChannels: channelCount,
		sources: [{ id: 'recording', storageKey: 'recording', sampleRate, channelCount, frameCount }],
		clips: [{ id: 'cut', sourceId: 'recording', timelineStartFrame: 0, durationFrames: frameCount, sourceDurationFrames: frameCount }],
		tracks: [{ id: 'track', name: 'Wide recording', clipIds: ['cut'] }],
	});
	const source = project.sources[0];
	assert.ok(source?.kind === 'audio');
	const writer = await store.beginSourceWrite(source.storageKey, source);
	await writer.write(channels);
	await writer.commit();
	await store.saveProject(project);
	await controller.actions.project.open(project);
	assert.equal(controller.project?.masterChannels, channelCount);
	assert.deepEqual(controller.getSnapshot().missingSourceIds, []);
	return { controller, engine, channels, native };
}

for (const channelCount of [12, 32]) test(`stock specialized analyzers retain channel ${channelCount} of a wide master`, async context => {
	const { controller, engine, channels } = await openWideRecording(context, spectrumRecording(channelCount));
	const audio = await engine.renderMix({ startFrame: 0, endFrame: frames });
	assert.ok(audio instanceof AudioBuffer);
	assert.equal(audio.numberOfChannels, channelCount);
	for (const [channel, expected] of channels.entries()) assert.deepEqual(audio.getChannelData(channel), expected);

	controller.actions.timeline.setExactSelection(0, spectrumFrames, { trackIds: [] });
	const cosine = context.mock.method(Math, 'cos');
	const spectrum = await controller.actions.analysis.plotSpectrum('master').finally(() => cosine.mock.restore());
	// Each radix-two transform evaluates the first stage's root at -π.
	const transforms = cosine.mock.calls.filter(({ arguments: [angle] }) => angle === -Math.PI).length;
	const repeated = await controller.actions.analysis.repeatLast();
	await controller.actions.timeline.selectTrack('track');
	controller.actions.timeline.setExactSelection(0, spectrumFrames, { trackIds: ['track'] });
	const trackSpectrum = await controller.actions.analysis.plotSpectrum();
	controller.actions.timeline.setExactSelection(2_900, 3_100, { trackIds: [] });
	const clipping = await controller.actions.analysis.findClipping('master');
	assert.deepEqual([spectrum !== null, trackSpectrum !== null, clipping !== null], [true, true, true],
		'Plot Spectrum on the master and selected track and Find Clipping on the master must complete');
	assert.partialDeepStrictEqual(spectrum, { type: 'spectrum', scope: 'master', startFrame: 0, endFrame: spectrumFrames,
		peak: { frequency: peakFrequency } });
	assert.ok(spectrum && typeof spectrum === 'object' && 'peak' in spectrum && spectrum.peak && typeof spectrum.peak === 'object'
		&& 'amplitude' in spectrum.peak && typeof spectrum.peak.amplitude === 'number');
	assert.ok(Math.abs(spectrum.peak.amplitude - toneAmplitude / Math.sqrt(channelCount)) < .000_01);
	assert.deepEqual(repeated, spectrum);
	assert.partialDeepStrictEqual(trackSpectrum, { type: 'spectrum', scope: 'track', trackId: 'track', peak: spectrum.peak });
	assert.partialDeepStrictEqual(clipping, { type: 'clipping', scope: 'master', startFrame: 2_900, endFrame: 3_100,
		regionCount: 1, clippedSamples: 7, regions: [{ startFrame: 3_000, endFrame: 3_005, frameCount: 5, clippedSamples: 7, peakAmplitude: 1.5 }] });
	context.diagnostic(`Observed ${transforms} out of ${channelCount} possible spectrum transforms`);
	assert.equal(transforms, 1);
});

test('loudness meters retain their actual eight-channel analyser boundary', async context => {
	const { controller, native } = await openWideRecording(context, spectrumRecording(12));
	controller.actions.timeline.setExactSelection(0, spectrumFrames, { trackIds: [] });
	const started = native.snapshot().offlineContexts;
	const analysis = controller.actions.analysis;
	for (const analyze of [() => analysis.run('master'), () => analysis.measureLoudness()]) {
		assert.equal(await analyze(), null);
		assert.match(JSON.stringify(controller.getSnapshot().status), /at most 8 channels.*EBU R 128/u);
	}
	assert.equal(native.snapshot().offlineContexts, started);
});

for (const channelCount of [8, 12, 32]) test(`stock Contrast measures all ${channelCount} master channels`, async context => {
	const half = 24_000;
	const channels = createFixtureArray(channelCount, () => new Float32Array(2 * half + 32));
	channels[0].fill(.25, 0, half).fill(.25 / 16, half, 2 * half);
	channels[channelCount - 1].fill(-.5, 0, half).fill(-.5 / 16, half, 2 * half);
	const { controller, engine } = await openWideRecording(context, channels);
	const audio = await engine.renderMix({ startFrame: 0, endFrame: 2 * half + 32 });
	assert.ok(audio instanceof AudioBuffer);
	assert.equal(audio.numberOfChannels, channelCount);
	for (const [channel, expected] of channels.entries()) assert.deepEqual(audio.getChannelData(channel), expected);

	const foregroundAmplitude = Math.sqrt((.25 ** 2 + .5 ** 2) / channelCount);
	const backgroundAmplitude = foregroundAmplitude / 16;
	const foregroundDb = 20 * Math.log10(foregroundAmplitude);
	const backgroundDb = 20 * Math.log10(backgroundAmplitude);
	const { analysis, timeline } = controller.actions;
	timeline.setExactSelection(0, half, { trackIds: [] });
	assert.partialDeepStrictEqual(await analysis.contrast('foreground', 'master'), { type: 'contrast',
		foreground: { rmsAmplitude: foregroundAmplitude, rmsDb: foregroundDb }, background: null });
	timeline.setExactSelection(half, 2 * half, { trackIds: [] });
	const report = await analysis.contrast('background', 'master');
	assert.partialDeepStrictEqual(report, { type: 'contrast', background: { rmsAmplitude: backgroundAmplitude, rmsDb: backgroundDb },
		differenceDb: foregroundDb - backgroundDb, passes: true });
	const snapshot = controller.getSnapshot();
	assert.deepEqual(snapshot.analysisReport, report);
	if (channelCount > 8) assert.equal(snapshot.analysis, null);
	else assert.partialDeepStrictEqual(snapshot.analysis, { rmsAmplitude: backgroundAmplitude, rmsDbfs: backgroundDb, truePeakEstimated: true });
	assert.deepEqual(await analysis.repeatLast(), report);

	timeline.setExactSelection(2 * half, 2 * half + 32, { trackIds: [] });
	assert.partialDeepStrictEqual(await analysis.contrast('background', 'master'), { background: { rmsAmplitude: 0, rmsDb: -120 },
		differenceDb: Infinity, passes: true });
});
