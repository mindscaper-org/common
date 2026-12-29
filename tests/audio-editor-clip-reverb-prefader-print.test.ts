/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createAudioSource } from '../src/common/editor/project-media-factory.ts';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { createEffect } from '../src/common/editor/effects.js';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

for (const mode of ['individual', 'bypassed', 'mix-down'] as const) test(`pre-fader ${mode} printing respects a clip's stereo reverb`, async context => {
	const factory = createNodeWebAudioEngineFactory(context);
	const { controller, store } = await controllerSession(context, { engine: factory.createEngine(), engineFactory: factory.createEngine });
	const source = createAudioSource({ id: 'source', storageKey: 'source', sampleRate: 48000, channelCount: 1, frameCount: 4800 });
	const pcm = new Float32Array(4800); pcm[0] = .5;
	const writer = await store.beginSourceWrite('source', source); await writer.write([pcm]); await writer.commit();
	const original = createSoundscaperProject({ sampleRate: 48000, sources: [source],
		clips: [{ id: 'clip', sourceId: 'source', durationFrames: 4800, effectsActive: mode !== 'bypassed', effects: [createEffect('reverb', { params: { duration: .05, mix: 1 } })] }],
		tracks: [{ id: 'voice', type: 'audio', clipIds: ['clip'], effectsActive: false }],
	});
	const project = createSoundscaperProject({ ...original, mixer: { ...original.mixer,
		sends: [{ id: 'pre', name: 'Pre', channelCount: 1, color: '#808080', gain: 0, pan: 0, mute: false, solo: false, collapsed: false, effectsActive: true, effects: [] }],
		edges: [...original.mixer.edges, { id: 'pre-send', kind: 'send', source: { kind: 'track', id: 'voice' }, destination: { kind: 'mixer-node', id: 'pre' },
			position: 'pre-fader', level: 1, enabled: true, channelMap: [0] }],
	} });
	await controller.actions.project.open(project);
	controller.actions.timeline.setSelection(0, 4800, { trackIds: ['voice'] });
	if (mode === 'individual') {
		const before = clipboardProject(controller.project);
		await assert.rejects(controller.actions.track.mixAndRender({ mixDown: false, renderEffects: true, replaceOriginals: true }), /pre-fader.*stereo reverb/iu);
		assert.deepEqual(clipboardProject(controller.project), before);
	} else {
		const printed = await controller.actions.track.mixAndRender({ mixDown: mode === 'mix-down', renderEffects: true, replaceOriginals: true }); assert.ok(printed);
		const result = clipboardProject(controller.project), clip = result.clips.find(clip => clip.id === printed.clipId)!;
		const output = result.sources.find(source => source.id === clip.sourceId)!; assert.ok(output.kind === 'audio');
		assert.equal(output.channelCount, mode === 'mix-down' ? 2 : 1);
		if (mode === 'mix-down') {
			const channels = await readCustodyPcm(store, output);
			assert.ok(channels[0]!.some((value, frame) => Math.abs(value - channels[1]![frame]!) > .001));
		}
	}
});

for (const state of ['wet', 'dry', 'disabled', 'effect-bypassed', 'rack-bypassed'] as const) test(`individual pre-fader print preserves only uniform effective stereo (${state})`, async context => {
	const sampleRate = 48_000, monoFrames = 3_600, stereoFrames = 4_800, stereoStart = 12_000;
	const duration = stereoStart + stereoFrames;
	const factory = createNodeWebAudioEngineFactory(context);
	const engine = factory.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: factory.createEngine });
	try {
		const mono = createAudioSource({ id: 'mono', storageKey: 'mono', sampleRate, channelCount: 1, frameCount: monoFrames });
		const stereo = createAudioSource({ id: 'stereo', storageKey: 'stereo', sampleRate, channelCount: 2, frameCount: stereoFrames });
		const base = createSoundscaperProject({ sampleRate, sources: [mono, stereo],
			clips: [{ id: 'mono-clip', sourceId: mono.id, durationFrames: monoFrames, effectsActive: state !== 'rack-bypassed',
				effects: [{ ...createEffect('reverb', { enabled: state !== 'disabled', params: { duration: .05, mix: state === 'dry' ? 0 : .8 } }),
					...(state === 'effect-bypassed' ? { bypassed: true } : {}) }] },
				{ id: 'stereo-clip', sourceId: stereo.id, timelineStartFrame: stereoStart, durationFrames: stereoFrames }],
			tracks: [{ id: 'voice', clipIds: ['mono-clip', 'stereo-clip'], gain: .5, pan: .3 }],
		});
		const project = createSoundscaperProject({ ...base, mixer: { ...base.mixer,
			sends: [{ id: 'aux', name: 'Aux', channelCount: 2, color: '#808080', gain: 1, pan: 0,
				mute: false, solo: false, collapsed: false, effectsActive: true, effects: [] }],
			edges: [...base.mixer.edges, { id: 'pre', kind: 'send', source: { kind: 'track', id: 'voice' },
				destination: { kind: 'mixer-node', id: 'aux' }, position: 'pre-fader', level: .4, enabled: true, channelMap: [0, 1] },
			{ id: 'aux-main', kind: 'assignment', source: { kind: 'mixer-node', id: 'aux' }, destination: { kind: 'master' },
				position: 'post-fader', level: 1, enabled: true, channelMap: [0, 1] }],
		} });
		const monoPcm = createFixtureSamples(monoFrames, (frame) => frame < 3_000 ? .08 * Math.sin(frame / 53) : 0);
		const stereoPcm = [createFixtureSamples(stereoFrames, (frame) => .04 * Math.sin(frame / 21)),
			createFixtureSamples(stereoFrames, (frame) => .06 * Math.sin(frame / 31))];
		for (const [source, pcm] of [[mono, [monoPcm]], [stereo, stereoPcm]] as const) {
			const writer = await store.beginSourceWrite(source.storageKey, source);
			await writer.write(pcm); await writer.commit();
		}
		await controller.actions.project.open(project);
		controller.actions.timeline.setSelection(0, duration, { trackIds: ['voice'] });
		const original = clipboardProject(controller.project), undoCount = controller.getSnapshot().history.undoEntries.length;
		const print = () => controller.actions.track.mixAndRender({ mixDown: false, renderEffects: true, replaceOriginals: true });
		if (state !== 'wet') {
			await assert.rejects(print(), /pre-fader.*changing channel widths/u);
			assert.deepEqual(clipboardProject(controller.project), original);
			assert.equal(controller.getSnapshot().history.undoEntries.length, undoCount);
			return;
		}
		const beforePre = await renderRoute(original, 'pre-fader');
		const beforePost = await renderRoute(original, 'post-fader');
		assert.ok(beforePre[0]!.some((sample, frame) => frame < monoFrames && Math.abs(sample - beforePre[1]![frame]!) > .001));
		const result = await print();
		assert.ok(result);
		const committed = clipboardProject(controller.project);
		const clip = committed.clips.find(clip => clip.id === result.clipId);
		const derived = committed.sources.find(source => source.id === clip?.sourceId);
		assert.ok(clip?.kind === 'audio' && derived?.kind === 'audio');
		assert.equal(derived.channelCount, 2);
		assert.equal(committed.tracks[0]?.type === 'audio' && committed.tracks[0].gain, .5);
		assert.equal(committed.tracks[0]?.type === 'audio' && committed.tracks[0].pan, .3);
		assert.deepEqual(committed.mixer, original.mixer);
		assert.equal(controller.getSnapshot().history.undoEntries.length, undoCount + 1);
		assertPcmChannelsEqual(await renderRoute(committed, 'pre-fader'), beforePre, 'pre-fader send');
		assertPcmChannelsEqual(await renderRoute(committed, 'post-fader'), beforePost, 'post-fader assignment');
		controller.actions.edit.undo();
		assertPcmChannelsEqual(await renderRoute(clipboardProject(controller.project), 'pre-fader'), beforePre, 'Undo pre-fader send');
		assertPcmChannelsEqual(await readCustodyPcm(store, mono), [monoPcm], 'original mono source');
		assertPcmChannelsEqual(await readCustodyPcm(store, stereo), stereoPcm, 'original stereo source');
	} finally { await controller.dispose(); await factory.dispose(); }

	async function renderRoute(project: ReturnType<typeof clipboardProject>, position: 'pre-fader' | 'post-fader') {
		const buffers = new Map<string, AudioBuffer>();
		for (const source of project.sources) {
			assert.ok(source.kind === 'audio');
			const buffer = await store.loadSourceAudioBuffer(source.storageKey, await engine.getAudioContext({ resume: false }));
			assert.ok(buffer instanceof AudioBuffer);
			buffers.set(source.id, buffer);
		}
		const mixer = { ...project.mixer, edges: project.mixer.edges.map(edge => edge.source.kind === 'track' && edge.position !== position
			? { ...edge, level: 0 } : edge) };
		const renderer = factory.createEngine();
		try {
			await renderer.loadProject(projectForRuntimeConsumers({ ...project, mixer }), buffers);
			const result = await renderer.renderMix({ startFrame: 0, endFrame: duration });
			assert.ok(result instanceof AudioBuffer);
			assert.equal(result.numberOfChannels, 2);
			return [result.getChannelData(0).slice(), result.getChannelData(1).slice()];
		} finally { await renderer.dispose(); }
	}
});
