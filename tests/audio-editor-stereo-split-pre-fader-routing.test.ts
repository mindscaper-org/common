/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000, frameCount = 4800;

for (const fixture of [
	{ name: 'default send', channelMap: [0, 1], enabled: true, kind: 'send' },
	{ name: 'implicit stereo send', channelMap: [], enabled: true, kind: 'send' },
	{ name: 'swapped send', channelMap: [1, 0], enabled: true, kind: 'send' },
	{ name: 'masked direct assignment', channelMap: [-1, 0], enabled: true, kind: 'assignment' },
	{ name: 'disabled authored send', channelMap: [1, -1], enabled: false, kind: 'send' },
] as const) test(`left/right stereo split retains the ${fixture.name} at its pre-fader tap`, async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const source = createAudioSource({ id: 'source', frameCount, sampleRate, channelCount: 2 });
	const clip = createAudioClip({ id: 'clip', sourceId: source.id, durationFrames: frameCount,
		sourceDurationFrames: frameCount, fadeInFrames: 0, fadeOutFrames: 0 });
	const track = createAudioTrack({ id: 'track', clipIds: [clip.id] });
	const project = createSoundscaperProject({ id: 'split-stereo-routing', sources: [source], clips: [clip], tracks: [track],
		sequences: [{ id: 'main', trackIds: [track.id] }], primarySequenceId: 'main' });
	const writer = await store.beginSourceWrite(source.storageKey, source);
	await writer.write([new Float32Array(frameCount).fill(.125), new Float32Array(frameCount).fill(-.125)]);
	await writer.commit();
	await store.saveProject(project);
	await controller.actions.project.open(project);
	if (fixture.kind === 'send') {
		const sendId = controller.actions.mixer.addBus('send');
		assert.ok(typeof sendId === 'string');
		controller.actions.mixer.setRoute(track.id, { sends: { [sendId]: .5 } });
	}
	const graph = clipboardProject(controller.project).mixer;
	const authored = graph.edges.find(edge => edge.kind === fixture.kind && edge.source.kind === 'track' && edge.source.id === track.id)!;
	controller.actions.edit.commit({ type: 'mixer-graph/set', expected: graph, mixer: { ...graph,
		edges: graph.edges.map(edge => edge.id === authored.id ? { ...edge, position: 'pre-fader', enabled: fixture.enabled, channelMap: fixture.channelMap } : edge) } });
	const lane = { id: 'edge-level', address: { kind: 'edge', edgeId: authored.id, parameterId: 'level' }, timebase: 'absolute-samples',
		points: [{ id: 'first', position: 0, value: .5 }, { id: 'second', position: 2400, value: .25 }], segments: [{ kind: 'hold' }] };
	controller.actions.edit.commit({ type: 'automation-lane/set', laneId: lane.id, expected: null, lane });
	const before = clipboardProject(controller.project);
	const samples = async (snapshot: ReturnType<typeof clipboardProject>) => {
		// Render exactly the current persisted graph and media, even while the live engine is refreshing.
		const contextPort = await engine.getAudioContext({ resume: false });
		const buffers = new Map<string, AudioBuffer>();
		for (const media of snapshot.sources) {
			assert.ok(media.kind === 'audio');
			const buffer = contextPort.createBuffer(media.channelCount, media.frameCount, media.sampleRate);
			for (let channel = 0; channel < media.channelCount; channel++) buffer.getChannelData(channel).set(await storedChannel(store, media.storageKey, channel));
			buffers.set(media.id, buffer);
		}
		engine.loadProject(projectForRuntimeConsumers(snapshot), buffers);
		const rendered = await engine.renderMix({ startFrame: 0, endFrame: frameCount, includeTail: false });
		assert.ok('getChannelData' in rendered);
		return [1200, 3600].map(frame => [rendered.getChannelData(0)[frame], rendered.getChannelData(1)[frame]]);
	};
	const original = [.125, -.125];
	const channels = fixture.channelMap.length ? fixture.channelMap : [0, 1];
	const expected = [.5, .25].map(level => channels.map((side, destination) => {
		const dry = fixture.kind === 'send' ? original[destination]! : 0;
		return dry + (fixture.enabled ? (original[side] ?? 0) * level : 0);
	}));
	assert.deepEqual(await samples(before), expected);
	const split = await controller.actions.track.splitStereoLR(track.id);
	assert.ok(split);
	const after = clipboardProject(controller.project);
	assert.deepEqual(await samples(after), expected);
	const copies = [split.leftTrackId, split.rightTrackId].map(trackId => after.mixer.edges.find(edge => edge.kind === fixture.kind
		&& edge.source.kind === 'track' && edge.source.id === trackId)!);
	assert.deepEqual(copies.map(edge => edge.channelMap), [0, 1].map(side => channels.map(channel => channel === side ? 0 : -1)));
	assert.ok(copies.every(edge => edge.position === 'pre-fader' && edge.enabled === fixture.enabled));
	assert.equal(copies[0]?.id, authored.id);
	assert.deepEqual(copies.map(edge => after.automationLanes.find(value => value.address.kind === 'edge'
		&& value.address.edgeId === edge.id)?.points.map(point => point.value)), [[.5, .25], [.5, .25]]);
	controller.actions.edit.undo();
	const restored = clipboardProject(controller.project);
	assert.deepEqual(restored.mixer, before.mixer);
	assert.deepEqual(restored.automationLanes, before.automationLanes);
	assert.deepEqual(await samples(restored), expected);
});
