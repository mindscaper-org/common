/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { evaluateClipFadeAt } from '../src/common/editor/audio-clip-transition-gain.ts';
import { envelopeValueAtFrame } from '../src/common/editor/automation.js';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { reaperSession } from './helpers/reaper-import-fixture.ts';
import { assertPcmSamplesEqual } from './helpers/assert-pcm-samples.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const RATE = 48_000;

async function takeSession(context: TestContext) {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	return async (text: string, pcm: readonly Float32Array[], rate = RATE) => {
		const audio = new File([Uint8Array.from(encodeWav(pcm, { sampleRate: rate, float: true }))], 'voice.wav');
		const opened = await controller.actions.project.openInterchange(new File([text], 'Take.RPP'), { mediaFiles: [audio] });
		assert.ok(opened && controller.project);
		return { controller, project: controller.project, report: opened.report, native, engine, store };
	};
}

async function openTake(context: TestContext, text: string, pcm: readonly Float32Array[], rate = RATE) {
	const open = await takeSession(context);
	return open(text, pcm, rate);
}

test('active REAPER take gain retains its native sign and leaves source PCM unchanged', async context => {
	const text = reaperSession().replace('VOLPAN 0.5 0 0.5 -1', 'VOLPAN 0.5 0 -0.5 -1');
	const { project, report, native, engine, store } = await openTake(context, text, [new Float32Array(RATE).fill(.25)]);
	const [clip] = project.clips, [source] = project.sources;
	assert.ok(clip?.kind === 'audio' && source?.kind === 'audio');
	assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames, clip.gain], [24_000, 12_000, 24_000, .25]);
	assert.equal(clip.inverted, true);
	assert.ok(!report.items.some(item => item.code === 'reaper.polarity-omitted'));
	const buffer = await store.loadSourceAudioBuffer(source.storageKey, await engine.getAudioContext({ resume: false }));
	assert.ok(buffer instanceof AudioBuffer);
	assert.ok(buffer.getChannelData(0).every(sample => sample === .25));
	const renderer = native.createEngine();
	try {
		renderer.loadProject(projectForRuntimeConsumers(project), new Map([[source.id, buffer]]));
		const rendered = await renderer.renderMix({ startFrame: 28_000, endFrame: 30_000 });
		assert.ok(rendered instanceof AudioBuffer);
		const expected = -.25 * .25 * .5 * .75 * Math.cos(Math.PI / 8);
		assert.ok(Math.abs(rendered.getChannelData(0)[1000]! - expected) < 1e-8);
	} finally { await renderer.dispose(); }
});

test('a linked 2x REAPER take plays a 500 Hz source at 1 kHz without rewriting its PCM', async context => {
	const text = reaperSession().replace('PLAYRATE 1 1 0', 'PLAYRATE 2 0 0');
	const tone = createFixtureSamples(RATE * 2, (index) => .4 * Math.sin(2 * Math.PI * 500 * index / RATE));
	const { controller, project, report, store, engine } = await openTake(context, text, [tone]);
	const [clip] = project.clips, [source] = project.sources, [track] = project.tracks;
	assert.ok(clip?.kind === 'audio' && source?.kind === 'audio' && track?.type === 'audio');
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames, clip.speedRatio, clip.linkPitchAndTempo],
		[24_000, 24_000, 12_000, 48_000, 2, true]);
	assert.ok(!report.items.some(item => item.code === 'reaper.transformed-item-omitted'));
	const buffer = await store.loadSourceAudioBuffer(source.storageKey, await engine.getAudioContext({ resume: false }));
	assert.ok(buffer instanceof AudioBuffer);
	assert.deepEqual(buffer.getChannelData(0), tone);
	await controller.actions.timeline.selectTrack(track.id);
	controller.actions.timeline.setExactSelection(25_200, 46_800, { trackIds: [track.id] });
	const spectrum = await controller.actions.analysis.plotSpectrum('track');
	assert.ok(spectrum && typeof spectrum === 'object' && 'peak' in spectrum && spectrum.peak && typeof spectrum.peak === 'object');
	assert.ok('frequency' in spectrum.peak && typeof spectrum.peak.frequency === 'number' && Math.abs(spectrum.peak.frequency - 1_000) < 25);
});

test('a decoded short 44.1 kHz source splits a 2x cut at its real source clock', async context => {
	const text = reaperSession().replace('PLAYRATE 1 1 0', 'PLAYRATE 2 1 0');
	const { project, report } = await openTake(context, text, [new Float32Array(33_075).fill(.25)], 44_100);
	const [clip, tail] = project.clips;
	assert.ok(clip?.kind === 'audio' && tail?.kind === 'audio');
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames, clip.speedRatio, clip.linkPitchAndTempo],
		[24_000, 12_000, 11_025, 22_050, 2, false]);
	assert.deepEqual([tail.timelineStartFrame, tail.durationFrames, tail.sourceStartFrame, tail.sourceDurationFrames, tail.speedRatio, tail.linkPitchAndTempo],
		[36_000, 12_000, 33_075, 22_050, 2, false]);
	assert.ok(report.items.some(item => item.code === 'reaper.clip-tail-retained-offline' && item.scope?.id === tail.id));
});

test('unlinked retiming on a three-channel REAPER source stays on the omission path', async context => {
	const text = reaperSession().replace('PLAYRATE 1 1 0', 'PLAYRATE 2 1 0');
	const { project, report } = await openTake(context, text, [new Float32Array(RATE), new Float32Array(RATE), new Float32Array(RATE)]);
	assert.equal(project.clips.length, 0);
	assert.ok(report.items.some(item => item.code === 'reaper.transformed-item-omitted'));
});

for (const rate of [RATE, 44_100]) test(`a short ${rate} Hz REAPER source retains the audible prefix of the authored fades`, async context => {
	const text = reaperSession();
	const open = await takeSession(context);
	const full = await open(text, [new Float32Array(rate).fill(.125)], rate);
	const [fullClip] = projectForRuntimeConsumers(full.project).clips;
	assert.ok(fullClip?.kind === 'audio');
	assert.deepEqual([fullClip.durationFrames, fullClip.fadeInFrames, fullClip.fadeOutFrames], [24_000, 480, 960]);
	assert.ok(!full.report.items.some(item => item.code === 'reaper.clip-source-extent-converted'));
	const render = async (take: Awaited<ReturnType<typeof openTake>>, endFrame: number) => {
		const [source] = take.project.sources;
		assert.ok(source?.kind === 'audio');
		const buffer = await take.store.loadSourceAudioBuffer(source.storageKey, await take.engine.getAudioContext({ resume: false }));
		assert.ok(buffer instanceof AudioBuffer);
		const renderer = take.native.createEngine();
		try {
			renderer.loadProject(projectForRuntimeConsumers(take.project), new Map([[source.id, buffer]]));
			const rendered = await renderer.renderMix({ startFrame: 24_000, endFrame });
			assert.ok(rendered instanceof AudioBuffer);
			return new Float32Array(rendered.getChannelData(0));
		} finally { await renderer.dispose(); }
	};
	const fullPcm = await render(full, 48_000);
	assert.ok(fullPcm[12_000]! > 0);
	assert.ok(fullPcm[23_990]! < fullPcm[12_000]! / 20);
	for (const { seconds, durationFrames } of [{ seconds: .255, durationFrames: 240 }, { seconds: .5, durationFrames: 12_000 }, { seconds: .74, durationFrames: 23_520 }]) {
		const retainedSourceFrames = Math.round(rate * seconds);
		const endFrame = 24_000 + durationFrames;
		const expected = await render(full, endFrame);
		const short = await open(text, [new Float32Array(retainedSourceFrames).fill(.125)], rate);
		const [clip, tail] = projectForRuntimeConsumers(short.project).clips;
		assert.ok(clip?.kind === 'audio' && tail?.kind === 'audio');
		assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames],
			[24_000, durationFrames, rate / 4, retainedSourceFrames - rate / 4]);
		assert.deepEqual([tail.timelineStartFrame, tail.durationFrames, tail.sourceStartFrame, tail.sourceDurationFrames],
			[endFrame, 24_000 - durationFrames, retainedSourceFrames, rate * .75 - retainedSourceFrames]);
		assert.equal(short.report.items.filter(item => item.code === 'reaper.clip-tail-retained-offline').length, 1);
		for (const frame of [0, Math.min(120, tail.durationFrames), Math.floor(tail.durationFrames / 2), tail.durationFrames]) {
			assert.ok(Math.abs(gainAt(tail, frame) - gainAt(fullClip, durationFrames + frame)) < 1e-8);
		}
		assertPcmSamplesEqual(await render(short, endFrame), expected, `retaining ${seconds} seconds of source`);
	}
});

function gainAt(clip: { durationFrames: number; fadeInFrames?: number; fadeOutFrames?: number; envelope?: unknown }, frame: number): number {
	const { durationFrames, fadeInFrames = 0, fadeOutFrames = 0, envelope } = clip;
	return envelopeValueAtFrame(envelope, frame, durationFrames) * evaluateClipFadeAt(frame, durationFrames, fadeInFrames, 'in')
		* evaluateClipFadeAt(frame, durationFrames, fadeOutFrames, 'out');
}
