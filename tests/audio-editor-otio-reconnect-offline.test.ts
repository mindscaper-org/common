/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { isUnboundInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import type { MediaClipLeaf } from '../src/common/editor/project-media-types.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';

const sampleRate = 48_000;
const time = (value: number) => ({ OTIO_SCHEMA: 'RationalTime.1', rate: sampleRate, value });
const range = (start: number, duration: number) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: time(start), duration: time(duration) });
const clip = (name: string, start: number, length: number) => ({ OTIO_SCHEMA: 'Clip.1', name, source_range: range(start, length),
	media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url: 'media/Voice.wav', available_range: range(0, sampleRate) } });
const edit = { OTIO_SCHEMA: 'Timeline.1', name: 'Offline dialogue', tracks: { OTIO_SCHEMA: 'Stack.1', children: [
	{ OTIO_SCHEMA: 'Track.1', name: 'Dialogue', kind: 'Audio', children: [
		{ OTIO_SCHEMA: 'Gap.1', source_range: range(0, 24_000) }, clip('Offline phrase', 12_000, 24_000), clip('Second cut', 36_000, 12_000),
	] },
] } };
const pcm = Float32Array.from({ length: sampleRate }, (_, frame) => ((frame % 53) - 25) / 64);
const wav = new File([Uint8Array.from(encodeWav([pcm, pcm], { sampleRate, float: true }))], 'Voice.wav', { type: 'audio/wav' });
function timing(clip: MediaClipLeaf) {
	assert.ok(clip.kind === 'audio');
	return [clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames, clip.sourceDurationFrames];
}

async function openOffline(context: TestContext) {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const writes = context.mock.method(store, 'beginSourceWrite');
	const opened = await openWorkspaceProjectFile(controller, new File([JSON.stringify(edit)], 'Dialogue.otio'), () => assert.fail('Unexpected Scape open'));
	assert.ok(opened && typeof opened === 'object' && 'report' in opened);
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	assert.equal(project.clips.length, 2);
	const [source] = project.sources;
	assert.ok(isUnboundInterchangeAudioSource(source));
	assert.deepEqual(controller.getSnapshot().missingSourceIds, [source.id]);
	assert.deepEqual(project.projectBin.clips, []);
	assert.deepEqual(project.clips.map(clip => clip.binItemId), [null, null]);
	assert.deepEqual(project.clips.map(timing), [[24_000, 12_000, 24_000, 24_000], [48_000, 36_000, 12_000, 12_000]]);
	assert.equal(writes.mock.callCount(), 0);
	return { controller, store, engine, native, project, source, writes };
}

test('reconnecting an imported offline OTIO original preserves its timeline uses in one Undo', async context => {
	const { controller, store, engine, native, project, source } = await openOffline(context);
	const first = project.clips[0]!;
	const { prepareReplacement, applyReplacement } = controller.actions.projectBin;
	const stage = await prepareReplacement(first.id, wav, 'unbound-timeline-audio');
	assert.ok(stage && !stage.requiresChoice);
	assert.deepEqual(controller.project?.clips, project.clips);
	assert.deepEqual(controller.project?.sources, project.sources);
	assert.equal(applyReplacement(stage.token), first.id);
	const repaired: unknown = controller.project;
	assert.ok(validateSoundscaperProject(repaired));
	const newSourceId = repaired.clips[0]?.sourceId;
	assert.ok(newSourceId && newSourceId !== source.id);
	assert.deepEqual(repaired.sources.map(source => source.id), [newSourceId]);
	assert.deepEqual(repaired.clips.map(clip => clip.sourceId), [newSourceId, newSourceId]);
	assert.deepEqual(repaired.clips.map(timing), project.clips.map(timing));
	assert.deepEqual(repaired.clips.map(clip => clip.id), project.clips.map(clip => clip.id));
	assert.deepEqual(repaired.tracks, project.tracks);
	assert.deepEqual(repaired.projectBin.clips, []);
	const replacement = repaired.sources.find(candidate => candidate.id === newSourceId);
	assert.ok(replacement?.kind === 'audio');
	const buffer = await store.loadSourceAudioBuffer(replacement.storageKey, await engine.getAudioContext({ resume: false }));
	assert.ok(buffer instanceof AudioBuffer);
	assert.ok(buffer.getChannelData(0).every((sample, frame) => Object.is(sample, pcm[frame])));
	const renderer = native.createEngine();
	renderer.loadProject(projectForRuntimeConsumers(repaired), new Map([[replacement.id, buffer]]));
	const audio = await renderer.renderMix({ startFrame: 24_000, endFrame: 60_000 });
	assert.ok(audio instanceof AudioBuffer);
	for (let channel = 0; channel < audio.numberOfChannels; channel++) {
		const mismatch = audio.getChannelData(channel).findIndex((sample, frame) => Math.abs(sample - pcm[12_000 + frame]!) > 1e-7);
		assert.equal(mismatch, -1, `Channel ${String(channel)} first differs at ${String(mismatch)}`);
	}
	controller.actions.edit.undo();
	assert.deepEqual(controller.project?.clips, project.clips);
	assert.deepEqual(controller.project?.sources, project.sources);
});

test('reconnect retires cancelled, short and mismatched staged audio', async context => {
	const { controller, store, project } = await openOffline(context);
	const first = project.clips[0]!;
	const retired = context.mock.method(store, 'deleteSource');
	const { prepareReplacement, cancelReplacement } = controller.actions.projectBin;
	const audio = (channels: readonly Float32Array[], rate = sampleRate) =>
		new File([Uint8Array.from(encodeWav(channels, { sampleRate: rate, float: true }))], 'Voice.wav', { type: 'audio/wav' });
	const short = pcm.subarray(0, 36_000);
	for (const file of [audio([short, short]), audio([pcm]), audio([pcm, pcm], 44_100)]) {
		const prior = retired.mock.callCount();
		await assert.rejects(prepareReplacement(first.id, file, 'unbound-timeline-audio'), /original sample rate and channel layout.*covers every cut/iu);
		assert.equal(retired.mock.callCount(), prior + 1);
		assert.equal(await store.getSourceMetadata(retired.mock.calls[prior]!.arguments[0]), null);
		assert.deepEqual(controller.project?.clips, project.clips);
		assert.deepEqual(controller.project?.sources, project.sources);
	}
	const stage = await prepareReplacement(first.id, wav, 'unbound-timeline-audio');
	assert.ok(stage && await cancelReplacement(stage.token));
	assert.equal(retired.mock.callCount(), 4);
	assert.equal(await store.getSourceMetadata(retired.mock.calls[3]!.arguments[0]), null);
	assert.deepEqual(controller.project?.clips, project.clips);
	assert.deepEqual(controller.project?.sources, project.sources);
});

test('timeline reconnection also rebinds sibling uses already kept in Project Bin', async context => {
	const { controller, project } = await openOffline(context);
	const [first, second] = project.clips;
	assert.ok(first && second);
	await controller.actions.projectBin.moveFromTimeline(first.id);
	const before: unknown = controller.project;
	assert.ok(validateSoundscaperProject(before));
	const [binClip] = before.projectBin.clips;
	assert.ok(binClip);
	const stage = await controller.actions.projectBin.prepareReplacement(second.id, wav, 'unbound-timeline-audio');
	assert.ok(stage);
	assert.equal(controller.actions.projectBin.applyReplacement(stage.token), second.id);
	const repaired: unknown = controller.project;
	assert.ok(validateSoundscaperProject(repaired));
	assert.notEqual(repaired.clips[0]?.sourceId, second.sourceId);
	assert.deepEqual(repaired.projectBin.clips.map(timing), before.projectBin.clips.map(timing));
	assert.deepEqual(repaired.projectBin.clips.map(clip => clip.binItemId), [binClip.binItemId]);
	assert.deepEqual(repaired.projectBin.clips.map(clip => clip.sourceId), [repaired.clips[0]?.sourceId]);
});

test('relinking an OTIO clip tail preserves the playable prefix and exact source offset', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const track = edit.tracks.children[0]!;
	const timeline = { ...edit, tracks: { ...edit.tracks, children: [{ ...track, children: track.children.slice(0, 2) }] } };
	const short = pcm.subarray(0, 18_000);
	const companion = new File([Uint8Array.from(encodeWav([short, short], { sampleRate, float: true }))], wav.name, { type: wav.type });
	const result = await controller.actions.project.openInterchange(new File([JSON.stringify(timeline)], 'Dialogue.otio'), { mediaFiles: [companion] });
	assert.ok(result && typeof result === 'object' && 'report' in result);
	const original: unknown = controller.project;
	assert.ok(validateSoundscaperProject(original));
	const [prefix, tail] = original.clips;
	assert.ok(prefix && tail);
	assert.notEqual(prefix.sourceId, tail.sourceId);
	assert.ok(isUnboundInterchangeAudioSource(original.sources.find(source => source.id === tail.sourceId)));
	assert.deepEqual(original.clips.map(timing), [[24_000, 12_000, 6_000, 6_000], [30_000, 18_000, 18_000, 18_000]]);
	const { prepareReplacement, applyReplacement } = controller.actions.projectBin;
	const stage = await prepareReplacement(tail.id, wav, 'unbound-timeline-audio');
	assert.ok(stage && !stage.requiresChoice);
	assert.equal(applyReplacement(stage.token), tail.id);
	const repaired: unknown = controller.project;
	assert.ok(validateSoundscaperProject(repaired));
	assert.deepEqual(repaired.clips[0], prefix);
	assert.deepEqual(repaired.clips.map(timing), original.clips.map(timing));
	const prefixSource = repaired.sources.find(source => source.id === prefix.sourceId);
	assert.deepEqual(prefixSource, original.sources.find(source => source.id === prefix.sourceId));
	const tailSource = repaired.sources.find(source => source.id === repaired.clips[1]?.sourceId);
	assert.ok(prefixSource?.kind === 'audio' && tailSource?.kind === 'audio' && tailSource.id !== tail.sourceId);
	const audioContext = await engine.getAudioContext({ resume: false });
	const prefixBuffer = await store.loadSourceAudioBuffer(prefixSource.storageKey, audioContext);
	const tailBuffer = await store.loadSourceAudioBuffer(tailSource.storageKey, audioContext);
	assert.ok(prefixBuffer instanceof AudioBuffer && tailBuffer instanceof AudioBuffer);
	assert.ok(prefixBuffer.getChannelData(0).every((sample, frame) => Object.is(sample, short[frame])));
	const renderer = native.createEngine();
	renderer.loadProject(projectForRuntimeConsumers(repaired), new Map([[prefixSource.id, prefixBuffer], [tailSource.id, tailBuffer]]));
	const rendered = await renderer.renderMix({ startFrame: 24_000, endFrame: 48_000 });
	assert.ok(rendered instanceof AudioBuffer);
	for (let channel = 0; channel < rendered.numberOfChannels; channel++) {
		assert.equal(rendered.getChannelData(channel).findIndex((sample, frame) => Math.abs(sample - pcm[12_000 + frame]!) > 1e-7), -1);
	}
	controller.actions.edit.undo();
	assert.deepEqual(controller.project?.clips, original.clips);
	assert.deepEqual(controller.project?.sources, original.sources);
});
