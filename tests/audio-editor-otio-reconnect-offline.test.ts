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
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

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
const pcm = createFixtureSamples(sampleRate, (frame) => ((frame % 53) - 25) / 64);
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
	for (const file of [audio([short, short]), audio([short, short, short]), audio([pcm, pcm], 44_099)]) {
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

test('Relink recovers an undeclared OTIO source clock when its current native bounds map exactly', async context => {
	const { controller, store, engine, native, project, source } = await openOffline(context);
	const [cut] = project.clips;
	assert.ok(cut);
	const originalRate = 44_100;
	const recording = new File([Uint8Array.from(encodeWav([pcm, pcm], { sampleRate: originalRate, float: true }))], wav.name, { type: wav.type });
	const { prepareReplacement, applyReplacement } = controller.actions.projectBin;
	const stage = await prepareReplacement(cut.id, recording, 'unbound-timeline-audio');
	assert.ok(stage && !stage.requiresChoice);
	assert.equal(applyReplacement(stage.token), cut.id);
	const rebound: unknown = controller.project;
	assert.ok(validateSoundscaperProject(rebound));
	assert.deepEqual(rebound.clips.map(timing), [[24_000, 11_025, 24_000, 22_050], [48_000, 33_075, 12_000, 11_025]]);
	assert.deepEqual(rebound.clips.map(clip => clip.id), project.clips.map(clip => clip.id));
	assert.ok(rebound.clips.every(clip => clip.kind === 'audio' && clip.fadeInFrames === 0 && clip.fadeOutFrames === 0));
	assert.deepEqual(rebound.mixer, project.mixer);
	const [verified] = rebound.sources;
	assert.ok(verified?.kind === 'audio' && verified.id !== source.id);
	assert.deepEqual([verified.sampleRate, verified.channelCount, verified.frameCount], [originalRate, 2, pcm.length]);
	const buffer = await store.loadSourceAudioBuffer(verified.storageKey, await engine.getAudioContext({ resume: false }));
	assert.ok(buffer instanceof AudioBuffer);
	assert.equal(buffer.getChannelData(0).findIndex((value, frame) => !Object.is(value, pcm[frame])), -1);
	const repairedEngine = native.createEngine();
	repairedEngine.loadProject(projectForRuntimeConsumers(rebound), new Map([[verified.id, buffer]]));
	const rendered = await repairedEngine.renderMix({ startFrame: 24_000, endFrame: 60_000 });
	assert.ok(rendered instanceof AudioBuffer);
	controller.actions.edit.undo();
	assert.deepEqual(controller.project?.clips, project.clips);
	assert.deepEqual(controller.project?.sources, project.sources);
	await controller.actions.project.openInterchange(new File([JSON.stringify(edit)], 'Dialogue.otio'), { mediaFiles: [recording] });
	const direct: unknown = controller.project;
	assert.ok(validateSoundscaperProject(direct));
	assert.deepEqual(direct.clips.map(timing), rebound.clips.map(timing));
	const [controlSource] = direct.sources;
	assert.ok(controlSource?.kind === 'audio');
	const controlEngine = native.createEngine();
	controlEngine.loadProject(projectForRuntimeConsumers(direct), new Map([[controlSource.id, buffer]]));
	const control = await controlEngine.renderMix({ startFrame: 24_000, endFrame: 60_000 });
	assert.ok(control instanceof AudioBuffer && control.length === rendered.length);
	for (let channel = 0; channel < rendered.numberOfChannels; channel++) {
		const expected: Float32Array = control.getChannelData(channel);
		const actual = rendered.getChannelData(channel);
		const mismatch = actual.findIndex((value, frame) => !Object.is(value, expected[frame]));
		assert.equal(mismatch, -1, `First mismatch at frame ${String(mismatch)}: ${String(actual[mismatch])} versus ${String(expected[mismatch])}`);
	}
});

test('OTIO retains offline source timing when an authored or rounded clock cannot establish its native replacement', async context => {
	const { controller } = await controllerSession(context);
	const track = edit.tracks.children[0]!;
	const cut = clip('First', 12_000, 24_000);
	const declared = { ...cut, media_reference: { ...cut.media_reference, metadata: { 'media.kw.soundscaper': {
		audioGeometry: { sampleRate, channelCount: 2 },
	} } } };
	const invalidDeclaration = { ...cut, media_reference: { ...cut.media_reference, metadata: { 'media.kw.soundscaper': {
		audioGeometry: { sampleRate: 0 },
	} } } };
	const rounded = { ...cut, source_range: { ...cut.source_range, start_time: { ...time(48_001), rate: 192_000 } } };
	for (const [children, rate, frames] of [[[declared], 44_100, 44_100], [[cut, declared], 44_100, 44_100],
		[[invalidDeclaration], 44_100, 44_100], [[rounded], 96_000, 96_000],
		[[clip('Unaligned', 12_001, 24_000)], 44_100, 44_100], [[cut], 44_100, 33_074]] as const) {
		const timeline = { ...edit, tracks: { ...edit.tracks, children: [{ ...track, children }] } };
		await openWorkspaceProjectFile(controller, new File([JSON.stringify(timeline)], 'Clock.otio'), () => assert.fail('Unexpected Scape open.'));
		const original: unknown = controller.project;
		assert.ok(validateSoundscaperProject(original));
		const [target] = original.clips;
		assert.ok(target);
		const channels = new Float32Array(frames).fill(.25);
		const recording = new File([Uint8Array.from(encodeWav([channels, channels], { sampleRate: rate, float: true }))], wav.name, { type: wav.type });
		await assert.rejects(controller.actions.projectBin.prepareReplacement(target.id, recording, 'unbound-timeline-audio'), /original sample rate and channel layout/iu);
		assert.deepEqual(controller.project?.clips, original.clips);
		assert.deepEqual(controller.project?.sources, original.sources);
	}
});

test('OTIO clock recovery preserves a trimmed cut and the separate original on its track', async context => {
	const { controller } = await controllerSession(context);
	const track = edit.tracks.children[0]!;
	const room = clip('Room', 12_000, 12_000);
	const timeline = { ...edit, tracks: { ...edit.tracks, children: [{ ...track, children: [
		...track.children, { ...room, media_reference: { ...room.media_reference, target_url: 'media/Room.wav' } },
	] }] } };
	await openWorkspaceProjectFile(controller, new File([JSON.stringify(timeline)], 'Clock.otio'), () => assert.fail('Unexpected Scape open.'));
	const opened: unknown = controller.project;
	assert.ok(validateSoundscaperProject(opened));
	const [target] = opened.clips;
	assert.ok(target?.kind === 'audio');
	await controller.actions.clip.trim(target.id, { timelineStartFrame: 25_600, durationFrames: 22_400 });
	const before: unknown = controller.project;
	assert.ok(validateSoundscaperProject(before));
	const [trimmed, sibling, unrelated] = before.clips;
	assert.ok(trimmed?.kind === 'audio' && sibling?.kind === 'audio' && unrelated?.kind === 'audio');
	assert.deepEqual([trimmed.sourceStartFrame, trimmed.sourceDurationFrames, trimmed.trimStartFrames], [13_600, 22_400, 1_600]);
	const recording = new File([Uint8Array.from(encodeWav([pcm, pcm], { sampleRate: 44_100, float: true }))], wav.name, { type: wav.type });
	const stage = await controller.actions.projectBin.prepareReplacement(trimmed.id, recording, 'unbound-timeline-audio');
	assert.ok(stage && controller.actions.projectBin.applyReplacement(stage.token) === trimmed.id);
	const repaired: unknown = controller.project;
	assert.ok(validateSoundscaperProject(repaired));
	const [rebound, linkedSibling, unchanged] = repaired.clips;
	assert.ok(rebound?.kind === 'audio' && linkedSibling?.kind === 'audio' && unchanged?.kind === 'audio');
	assert.notEqual(rebound.sourceId, trimmed.sourceId);
	assert.equal(linkedSibling.sourceId, rebound.sourceId);
	assert.deepEqual([rebound.sourceStartFrame, rebound.sourceDurationFrames, rebound.trimStartFrames], [12_495, 20_580, 1_470]);
	assert.deepEqual([rebound.timelineStartFrame, rebound.durationFrames, rebound.fadeInFrames, rebound.fadeOutFrames],
		[trimmed.timelineStartFrame, trimmed.durationFrames, trimmed.fadeInFrames, trimmed.fadeOutFrames]);
	assert.deepEqual(unchanged, unrelated);
	assert.deepEqual(repaired.sources.find(item => item.id === unrelated.sourceId), before.sources.find(item => item.id === unrelated.sourceId));
	controller.actions.edit.undo();
	assert.deepEqual(controller.project?.clips, before.clips);
	assert.deepEqual(controller.project?.sources, before.sources);
});
