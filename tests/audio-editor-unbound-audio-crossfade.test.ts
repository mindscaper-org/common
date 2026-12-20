/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeWav } from '../src/common/editor/wav.js';
import { projectClipsToViewport } from '../src/common/editor/design-system-adapters/timeline.ts';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { createCrossfadeOverlays } from '../src/common/editor/ui/timeline/TrackOverlapOverlays.jsx';
import { crossfadedClipFadeEdges } from '../src/common/editor/ui/timeline/clip-fade-crossfaded-edges.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000;

function recording(id: string, frameCount: number) {
	return { id, storageKey: id, sampleRate, channelCount: 2, frameCount };
}

function cut(id: string, sourceId: string, timelineStartFrame: number, sourceStartFrame = 0) {
	return { id, sourceId, timelineStartFrame, sourceStartFrame, durationFrames: 12_000, sourceDurationFrames: 12_000 };
}

test('an unbound audio edit leaves the overlapping neighbor intact until its original is replaced', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const tail = cut('tail', 'offline', 12_000, 12_000);
	const project = createSoundscaperProject({
		id: 'offline-tail-neighbor', sampleRate, masterChannels: 2,
		sources: [recording('original', 12_000), recording('neighbor-pcm', 12_000),
			{ ...recording('offline', 24_000), opaqueExtensions: {
				'soundscaper.interchange': { format: 'otio', mediaId: 'original', path: 'original.wav', offline: true },
			} }],
		clips: [cut('prefix', 'original', 0), tail, cut('neighbor', 'neighbor-pcm', 18_000)],
		tracks: [{ id: 'track', name: 'Audio', clipIds: ['prefix', 'tail', 'neighbor'] }],
		projectBin: { clips: [{ ...tail, id: 'offline-bin', binItemId: 'offline-bin' }] },
	});
	// Even a coincident body cannot give this unbound edit authority to crossfade.
	for (const source of project.sources) {
		assert.equal(source.kind, 'audio');
		const writer = await store.beginSourceWrite(source.storageKey, source);
		const channel = new Float32Array(source.frameCount).fill(source.id === 'original' ? .25 : source.id === 'offline' ? .75 : .5);
		await writer.write([channel, channel]);
		await writer.commit();
	}
	await store.saveProject(project);
	await controller.actions.project.open(project);
	assert.deepEqual(controller.getSnapshot().missingSourceIds, ['offline']);
	const render = async () => {
		const result = await engine.renderMix({ startFrame: 0, endFrame: 30_000 });
		assert.ok(result instanceof AudioBuffer);
		return result;
	};
	const before = await render();
	const offline = before.getChannelData(0);
	assert.deepEqual(offline, before.getChannelData(1));
	assert.deepEqual(offline.subarray(0, 12_000), new Float32Array(12_000).fill(.25));
	assert.deepEqual(offline.subarray(12_000, 18_000), new Float32Array(6_000));
	assert.ok(offline.subarray(18_000).every(sample => sample === .5),
		`neighbor must be unchanged throughout the overlap; first sample was ${String(offline[18_000])}`);
	assert.deepEqual(projectCrossfades(controller.project), { overlays: [], controls: [] });

	const audioContext = await engine.getAudioContext();
	assert.ok(audioContext instanceof AudioContext);
	const tap = audioContext.createScriptProcessor(256, 2, 1);
	const output = engine.getPlaybackDestination();
	output.connect(tap);
	tap.connect(audioContext.destination);
	let neighborFrames = 0;
	tap.onaudioprocess = ({ inputBuffer }) => {
		for (const value of inputBuffer.getChannelData(0)) if (value === .5) neighborFrames++;
	};
	try {
		await controller.actions.transport.playPause();
		assert.equal(engine.getState().state, 'playing');
		for (let check = 0; check < 100 && neighborFrames < 11_488; check++) {
			await new Promise<void>(resolve => { setTimeout(resolve, 10); });
		}
		assert.ok(neighborFrames >= 11_488, `expected playback of the full neighbor, got ${String(neighborFrames)} frames`);
	} finally {
		tap.onaudioprocess = null;
		output.disconnect(tap);
		tap.disconnect();
		await controller.actions.transport.stop();
	}

	const channel = new Float32Array(24_000).fill(.25);
	const wav = Uint8Array.from(encodeWav([channel, channel], { sampleRate, float: true }));
	const staged = await controller.actions.projectBin.prepareReplacement('offline-bin', new File([wav], 'Original.wav', { type: 'audio/wav' }));
	assert.ok(staged);
	assert.ok(controller.actions.projectBin.applyReplacement(staged.token, 'keep-spacing'));
	const current: unknown = controller.project;
	assert.ok(validateSoundscaperProject(current));
	assert.notEqual(current.clips.find(clip => clip.id === 'tail')?.sourceId, 'offline');
	assert.deepEqual(projectCrossfades(current), { overlays: ['tail:neighbor:18000:24000'], controls: ['neighbor:in', 'tail:out'] });
	const after = await render();
	const replaced = after.getChannelData(0);
	assert.deepEqual(replaced, after.getChannelData(1));
	assert.equal(replaced[18_000], .25);
	assert.ok(Math.abs(replaced[21_000]! - (.25 + .5) * Math.SQRT1_2) < 1e-6);
	assert.equal(replaced[24_000], .5);
	controller.actions.edit.undo();
	assert.deepEqual((await render()).getChannelData(0), offline);
});

function projectCrossfades(project: unknown) {
	assert.ok(validateSoundscaperProject(project));
	const sourceLookup = new Map(project.sources.map(source => [source.id, source]));
	const { clips } = projectForRuntimeConsumers(project);
	const projection = projectClipsToViewport(clips, { viewportStartFrame: 0, viewportDurationFrames: 30_000, sampleRate });
	const overlays = createCrossfadeOverlays(projection.clips, projection.overscanStartFrame, 100, sampleRate, sourceLookup);
	return { overlays: overlays.map(({ id }) => id), controls: [...crossfadedClipFadeEdges(clips, sourceLookup)].sort() };
}
