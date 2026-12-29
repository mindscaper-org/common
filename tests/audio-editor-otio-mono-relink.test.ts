/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createClipSourcePreviewProject } from '../src/common/editor/controller/clip-video/internal/clip-source-preview-project.ts';
import { readDawprojectArchive } from '../src/common/editor/dawproject-archive.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { validateSoundscaperProject, type SoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { readWavePcm } from './helpers/read-wave-pcm.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const rate = 44_100;
const mono = createFixtureSamples(rate, (frame) => (frame % 83 - 41) / 64);
const planesFor = (width: number) => [mono, ...Array.from({ length: width - 1 }, (_, index) =>
	createFixtureSamples(rate, (frame) => ((frame + index * 3) % 83 - 41) * (index + 2) / 2_048))];
const wave = (name = 'Dialogue.wav', channels: readonly Float32Array[] = [mono]) =>
	new File([Uint8Array.from(encodeWav(channels, { sampleRate: rate, float: true }))], name, { type: 'audio/wav' });
const time = (value: number) => ({ OTIO_SCHEMA: 'RationalTime.1', rate: 24, value });
const range = (start: number, duration: number) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: time(start), duration: time(duration) });
const cut = (name: string, metadata = {}) => ({ OTIO_SCHEMA: 'Clip.1', name, source_range: range(6, 12),
	media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url: `Media/${name}.wav`, available_range: range(0, 24), metadata } });
const otio = (children = [cut('Dialogue')]) => new File([JSON.stringify({ OTIO_SCHEMA: 'Timeline.1', name: 'Dialogue edit',
	tracks: { OTIO_SCHEMA: 'Stack.1', children: [{ OTIO_SCHEMA: 'Track.1', kind: 'Audio', children }] } })], 'Dialogue.otio');

function projectOf(controller: { readonly project?: unknown }) {
	const { project } = controller;
	assert.ok(validateSoundscaperProject(project));
	return project;
}

function assignment(project: SoundscaperProject) {
	const route = project.mixer.edges.find(edge => edge.source.kind === 'track' && edge.source.id === project.tracks[0]?.id && edge.kind === 'assignment');
	assert.ok(route);
	return route;
}

function assertPlanes(actual: readonly Float32Array[], original: readonly Float32Array[]) {
	assert.equal(actual.length, original.length);
	for (const [channel, expected] of original.entries()) {
		const plane = actual[channel];
		assert.ok(plane && plane.length === expected.length);
		assert.equal(plane.findIndex((value, frame) => !Object.is(value, expected[frame])), -1, `Channel ${String(channel + 1)}`);
	}
}

for (const width of [1, 3, 6, 32]) test(`Relink recovers an undeclared ${String(width)}-plane OTIO source and its original default assignment`, async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const saved: Blob[] = [];
	const fileService = { ...createAudioEditorFileService({ bridge: null, scope: {}, document: null }), async saveFile(request: unknown = {}) {
		assert.ok(request && typeof request === 'object');
		const blob: unknown = Reflect.get(request, 'blob'), fileName: unknown = Reflect.get(request, 'suggestedName');
		assert.ok(blob instanceof Blob && typeof fileName === 'string');
		saved.push(blob);
		return { method: 'download' as const, fileName, size: blob.size };
	} };
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine, fileService });
	await openWorkspaceProjectFile(controller, otio(), () => assert.fail('Unexpected Scape open.'));
	const before = projectOf(controller);
	const [clip] = before.clips;
	assert.ok(clip?.kind === 'audio');
	assert.deepEqual(assignment(before).channelMap, [0, 1]);
	const planes = planesFor(width);
	const original = wave('Dialogue.wav', planes);
	const stage = await controller.actions.projectBin.prepareReplacement(clip.id, original, 'unbound-timeline-audio');
	assert.ok(stage && !stage.requiresChoice);
	assert.equal(controller.actions.projectBin.applyReplacement(stage.token), clip.id);
	const rebound = projectOf(controller);
	const [updated] = rebound.clips;
	const [source] = rebound.sources;
	assert.ok(updated?.kind === 'audio' && source?.kind === 'audio');
	assert.deepEqual([updated.id, updated.timelineStartFrame, updated.durationFrames, updated.sourceStartFrame, updated.sourceDurationFrames],
		[clip.id, clip.timelineStartFrame, clip.durationFrames, 11_025, 22_050]);
	assert.deepEqual([source.sampleRate, source.channelCount, source.frameCount], [rate, width, mono.length]);
	assert.deepEqual(assignment(rebound), { ...assignment(before), channelMap: width === 1 ? [0, 0] : [0, 1] });
	assert.deepEqual(rebound.mixer.edges.filter(edge => edge.id !== assignment(before).id), before.mixer.edges.filter(edge => edge.id !== assignment(before).id));
	const buffer = await store.loadSourceAudioBuffer(source.storageKey, await engine.getAudioContext({ resume: false }));
	assert.ok(buffer instanceof AudioBuffer);
	assert.equal(buffer.numberOfChannels, width);
	assertPlanes(planes.map((_, channel) => buffer.getChannelData(channel)), planes);
	const focus = controller.actions.clipSourcePreview.focus(updated.id);
	const window = await controller.actions.timeline.requestWaveformPcmWindow(updated.id, { startFrame: 11_025, endFrame: 11_100 });
	assert.ok(window && !('pixelsPerSample' in window) && window.sourceId === source.id && window.channels.length === width);
	assertPlanes(window.channels, planes.map(plane => plane.subarray(window.startFrame, window.endFrame)));
	controller.actions.clipSourcePreview.blur();
	const exported = await controller.actions.project.saveDawproject();
	assert.ok(exported.report && typeof exported.report === 'object');
	const rows: unknown = Reflect.get(exported.report, 'items');
	assert.ok(Array.isArray(rows));
	assert.ok(!rows.some(row => row?.code === 'dawproject.routing-features-omitted'));
	const archive = await readDawprojectArchive(saved[0]!);
	try {
		const [audio] = archive.entryNames.filter(name => name.endsWith('.wav'));
		assert.ok(audio);
		const media = await archive.readEntry(audio);
		assert.ok(media);
		const pcm = readWavePcm(new Uint8Array(await media.arrayBuffer()));
		assert.equal(pcm.sampleRate, rate);
		assertPlanes(pcm.channels, planes);
	} finally { await archive.close(); }
	controller.actions.edit.undo();
	assert.deepEqual(controller.project?.clips, before.clips);
	assert.deepEqual(controller.project?.sources, before.sources);
	assert.deepEqual(controller.project?.mixer, before.mixer);
	await controller.actions.project.openInterchange(otio(), { mediaFiles: [original] });
	const direct = projectOf(controller);
	const [controlClip] = direct.clips;
	const [controlSource] = direct.sources;
	assert.ok(controlClip?.kind === 'audio' && controlSource?.kind === 'audio');
	assert.deepEqual(assignment(direct).channelMap, assignment(rebound).channelMap);
	const compare = async (preview: boolean) => {
		const actual = native.createEngine(), control = native.createEngine();
		const actualProject = projectForRuntimeConsumers(rebound), controlProject = projectForRuntimeConsumers(direct);
		actual.loadProject(preview ? createClipSourcePreviewProject({ ...actualProject, sources: [source] }, updated.id) : actualProject, new Map([[source.id, buffer]]));
		control.loadProject(preview ? createClipSourcePreviewProject({ ...controlProject, sources: [controlSource] }, controlClip.id) : controlProject,
			new Map([[controlSource.id, buffer]]));
		const endFrame = preview ? focus.durationFrames : 24_000;
		const actualPcm: unknown = await actual.renderMix({ startFrame: 0, endFrame });
		const controlPcm: unknown = await control.renderMix({ startFrame: 0, endFrame });
		assert.ok(actualPcm instanceof AudioBuffer && controlPcm instanceof AudioBuffer);
		assert.equal(actualPcm.length, controlPcm.length);
		assert.equal(actualPcm.numberOfChannels, controlPcm.numberOfChannels);
		assert.ok(actualPcm.getChannelData(0).some(sample => sample !== 0));
		for (let channel = 0; channel < actualPcm.numberOfChannels; channel++) {
			const expected: Float32Array = controlPcm.getChannelData(channel);
			assert.equal(actualPcm.getChannelData(channel).findIndex((value, frame): boolean => !Object.is(value, expected[frame])), -1);
		}
	};
	await compare(false);
	await compare(true);
});

for (const fixture of ['declared width', 'later declared width', 'authored bus', 'mixed media'] as const) test(`OTIO mono Relink retains ${fixture} custody`, async context => {
	const { controller } = await controllerSession(context);
	const declared = cut('Dialogue', { 'media.kw.soundscaper': { audioGeometry: { channelCount: 2 } } });
	const input = fixture === 'declared width' ? otio([declared])
		: fixture === 'later declared width' ? otio([cut('Dialogue'), declared]) : fixture === 'mixed media' ? otio([cut('Dialogue'), cut('Room')]) : otio();
	if (fixture === 'mixed media') await controller.actions.project.openInterchange(input, { mediaFiles: [wave('Room.wav', [mono, mono])] });
	else await openWorkspaceProjectFile(controller, input, () => assert.fail('Unexpected Scape open.'));
	if (fixture === 'authored bus') {
		const groupId = controller.actions.mixer.addBus('group');
		assert.ok(groupId);
		const project = projectOf(controller);
		const route = assignment(project);
		await controller.actions.edit.commit({ type: 'mixer-graph/set', expected: { ...project.mixer }, mixer: {
			...project.mixer, edges: project.mixer.edges.map(edge => edge.id === route.id
				? { ...edge, destination: { kind: 'mixer-node', id: groupId } } : edge),
		} });
	}
	const before = projectOf(controller);
	const [clip] = before.clips;
	assert.ok(clip);
	for (const width of [1, 3]) await assert.rejects(controller.actions.projectBin.prepareReplacement(clip.id,
		wave('Dialogue.wav', planesFor(width)), 'unbound-timeline-audio'), /original sample rate and channel layout/iu);
	assert.deepEqual(controller.project, before);
});

for (const width of [1, 6]) test(`OTIO ${String(width)}-plane Relink preserves another track’s authored map`, async context => {
	const { controller } = await controllerSession(context);
	const input = new File([JSON.stringify({ OTIO_SCHEMA: 'Timeline.1', name: 'Dialogue edit', tracks: { OTIO_SCHEMA: 'Stack.1', children: [
		{ OTIO_SCHEMA: 'Track.1', kind: 'Audio', children: [cut('Dialogue')] },
		{ OTIO_SCHEMA: 'Track.1', kind: 'Audio', children: [cut('Room')] },
	] } })], 'Dialogue.otio');
	await controller.actions.project.openInterchange(input, { mediaFiles: [wave('Room.wav', [mono, mono])] });
	const imported = projectOf(controller);
	const [targetTrack, roomTrack] = imported.tracks;
	assert.ok(targetTrack?.type === 'audio' && roomTrack?.type === 'audio');
	const target = imported.clips.find(clip => targetTrack.clipIds.includes(clip.id));
	const room = imported.clips.find(clip => roomTrack.clipIds.includes(clip.id));
	const roomAssignment = imported.mixer.edges.find(edge => edge.source.kind === 'track' && edge.source.id === roomTrack.id && edge.kind === 'assignment');
	assert.ok(target?.kind === 'audio' && room?.kind === 'audio' && roomAssignment);
	const authored = { ...roomAssignment, channelMap: [1, 0] };
	await controller.actions.edit.commit({ type: 'mixer-graph/set', expected: { ...imported.mixer }, mixer: {
		...imported.mixer, edges: imported.mixer.edges.map(edge => edge.id === roomAssignment.id ? authored : edge),
	} });
	const before = projectOf(controller);
	const stage = await controller.actions.projectBin.prepareReplacement(target.id, wave('Dialogue.wav', planesFor(width)), 'unbound-timeline-audio');
	assert.ok(stage && controller.actions.projectBin.applyReplacement(stage.token) === target.id);
	const rebound = projectOf(controller);
	const route = rebound.mixer.edges.find(edge => edge.source.kind === 'track' && edge.source.id === targetTrack.id && edge.kind === 'assignment');
	assert.deepEqual(route?.channelMap, width === 1 ? [0, 0] : [0, 1]);
	assert.deepEqual(rebound.mixer.edges.find(edge => edge.id === roomAssignment.id), authored);
	assert.deepEqual(rebound.clips.find(clip => clip.id === room.id), room);
	assert.deepEqual(rebound.sources.find(source => source.id === room.sourceId), before.sources.find(source => source.id === room.sourceId));
	controller.actions.edit.undo();
	assert.deepEqual(controller.project?.mixer, before.mixer);
	assert.deepEqual(controller.project?.clips, before.clips);
	assert.deepEqual(controller.project?.sources, before.sources);
});

test('OTIO Relink retains the existing audio import width limit', async context => {
	const { controller } = await controllerSession(context);
	await openWorkspaceProjectFile(controller, otio(), () => assert.fail('Unexpected Scape open.'));
	const before = projectOf(controller);
	const [clip] = before.clips;
	assert.ok(clip);
	await assert.rejects(controller.actions.projectBin.prepareReplacement(clip.id, wave('Dialogue.wav', planesFor(33)), 'unbound-timeline-audio'), /supports 1–32 channels/iu);
	assert.deepEqual(controller.project, before);
});
