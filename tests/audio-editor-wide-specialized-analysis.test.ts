/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000;
const frames = 4_096;
const spectrumFrames = 2_048;
const peakFrequency = 750;
const toneAmplitude = .5;

async function openWideRecording(context: TestContext, channelCount: number) {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));
	const last = channels[channelCount - 1]!;
	for (let frame = 0; frame < spectrumFrames; frame++) last[frame] = toneAmplitude * Math.sin(2 * Math.PI * peakFrequency * frame / sampleRate);
	last.fill(-1.25, 3_000, 3_005);
	channels[0]!.fill(1.5, 3_002, 3_004);
	const project = createSoundscaperProject({
		id: `wide-analysis-${channelCount}`, sampleRate, masterChannels: channelCount,
		sources: [{ id: 'recording', storageKey: 'recording', sampleRate, channelCount, frameCount: frames }],
		clips: [{ id: 'cut', sourceId: 'recording', timelineStartFrame: 0, durationFrames: frames, sourceDurationFrames: frames }],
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
	const { controller, engine, channels } = await openWideRecording(context, channelCount);
	const audio = await engine.renderMix({ startFrame: 0, endFrame: frames });
	assert.ok(audio instanceof AudioBuffer);
	assert.equal(audio.numberOfChannels, channelCount);
	for (const [channel, expected] of channels.entries()) assert.deepEqual(audio.getChannelData(channel), expected);

	controller.actions.timeline.setExactSelection(0, spectrumFrames, { trackIds: [] });
	const spectrum = await controller.actions.analysis.plotSpectrum('master');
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
});

test('meters and contrast retain their actual eight-channel analyser boundary', async context => {
	const { controller, native } = await openWideRecording(context, 12);
	controller.actions.timeline.setExactSelection(0, spectrumFrames, { trackIds: [] });
	const started = native.snapshot().offlineContexts;
	const analysis = controller.actions.analysis;
	for (const analyze of [() => analysis.run('master'), () => analysis.contrast('foreground', 'master'), () => analysis.measureLoudness()]) {
		assert.equal(await analyze(), null);
		assert.match(JSON.stringify(controller.getSnapshot().status), /at most 8 channels.*EBU R 128/u);
	}
	assert.equal(native.snapshot().offlineContexts, started);
});
