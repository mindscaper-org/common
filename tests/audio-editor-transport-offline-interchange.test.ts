/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';

const SAMPLE_RATE = 48_000;
const CLIP_FRAMES = 9_600;
const OFFLINE_SOURCE_FRAMES = 4_000;
const OFFLINE_CLIP_FRAMES = 6_000;

test('ordinary Play keeps a retimed offline cut quiet and plays available audio without weakening export', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const source = createAudioSource({ id: 'programme', sampleRate: SAMPLE_RATE, frameCount: CLIP_FRAMES, channelCount: 1 });
	const offline = createAudioSource({ id: 'offline', sampleRate: SAMPLE_RATE, frameCount: OFFLINE_SOURCE_FRAMES, channelCount: 1,
		opaqueExtensions: { 'soundscaper.interchange': { format: 'sesx', mediaId: 'offline', path: '', offline: true } } });
	const clips = [
		createAudioClip({ id: 'programme-cut', sourceId: source.id, durationFrames: CLIP_FRAMES, sourceDurationFrames: CLIP_FRAMES }),
		createAudioClip({ id: 'offline-cut', sourceId: offline.id, timelineStartFrame: CLIP_FRAMES, durationFrames: OFFLINE_CLIP_FRAMES,
			sourceDurationFrames: OFFLINE_SOURCE_FRAMES, speedRatio: OFFLINE_SOURCE_FRAMES / OFFLINE_CLIP_FRAMES }),
	];
	const project = createSoundscaperProject({ id: 'partial-playback', sampleRate: SAMPLE_RATE, sources: [source, offline], clips,
		tracks: [createAudioTrack({ id: 'track', clipIds: clips.map(clip => clip.id) })] });
	const writer = await store.beginSourceWrite(source.storageKey, source);
	await writer.write([new Float32Array(CLIP_FRAMES).fill(.25)]);
	await writer.commit();
	await store.saveProject(project);
	await controller.actions.project.open(project);
	assert.equal(controller.project?.clips.length, 2);
	assert.deepEqual(controller.getSnapshot().missingSourceIds, [offline.id]);
	const audioContext = await engine.getAudioContext();
	assert.ok(audioContext instanceof AudioContext);
	const tap = audioContext.createScriptProcessor(256, 2, 1);
	const output = engine.getPlaybackDestination();
	output.connect(tap);
	tap.connect(audioContext.destination);
	const expected = .25 * Math.SQRT1_2;
	let played = 0, trailingSilent = 0, unexpectedPeak = 0;
	tap.onaudioprocess = ({ inputBuffer }) => {
		for (const value of inputBuffer.getChannelData(0)) {
			if (Math.abs(value - expected) < .00001) played++;
			else if (value === 0) { if (played) trailingSilent++; }
			else unexpectedPeak = Math.max(unexpectedPeak, Math.abs(value));
		}
	};
	try {
		await controller.actions.transport.playPause();
		assert.equal(engine.getState().state, 'playing');
		for (let check = 0; check < 100 && (played < CLIP_FRAMES - 512 || trailingSilent < OFFLINE_CLIP_FRAMES - 512); check++) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		assert.ok(played >= CLIP_FRAMES - 512, `expected the original programme, got ${played} frames`);
		assert.ok(trailingSilent >= OFFLINE_CLIP_FRAMES - 512, `expected the offline remainder to be quiet, got ${trailingSilent} frames`);
		assert.ok(unexpectedPeak <= expected + .00001);
		await controller.actions.transport.stop();
		await assert.rejects(async () => await controller.actions.export.start({ format: 'wav', range: 'project' }), /sources are missing/u);
	} finally {
		tap.onaudioprocess = null;
		output.disconnect(tap);
		tap.disconnect();
		await controller.dispose();
		await native.dispose();
	}
});

test('ordinary Play still refuses an unexpectedly missing managed recording', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const source = createAudioSource({ id: 'missing', sampleRate: SAMPLE_RATE, frameCount: CLIP_FRAMES, channelCount: 1 });
	const clip = createAudioClip({ id: 'clip', sourceId: source.id, durationFrames: CLIP_FRAMES, sourceDurationFrames: CLIP_FRAMES });
	const project = createSoundscaperProject({ id: 'missing-recording', sampleRate: SAMPLE_RATE, sources: [source], clips: [clip],
		tracks: [createAudioTrack({ id: 'track', clipIds: [clip.id] })] });
	await store.saveProject(project);
	await controller.actions.project.open(project);
	assert.deepEqual(controller.getSnapshot().missingSourceIds, [source.id]);
	try {
		await assert.rejects(async () => await controller.actions.transport.playPause(), /sources are missing/u);
		assert.equal(engine.getState().state, 'stopped');
	} finally { await controller.dispose(); await native.dispose(); }
});
