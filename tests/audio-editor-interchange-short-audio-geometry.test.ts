/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isUnboundInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { hindenburgSession } from './helpers/hindenburg-import-fixture.ts';
import { proToolsFixture } from './helpers/protools-import-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureArray, createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const rate = 44_100;
const mono = createFixtureSamples(rate, (frame) => (frame % 23 - 10) / 32);
const media = (name = 'voice.wav', frames = mono.length, width = 1, sampleRate = rate) =>
	new File([Uint8Array.from(encodeWav(createFixtureArray(width, () => mono.subarray(0, frames)), { sampleRate, float: true }))], name, { type: 'audio/wav' });

function projectOf(controller: { readonly project?: unknown }) {
	const { project } = controller;
	assert.ok(validateSoundscaperProject(project));
	return project;
}

for (const [format, edit] of [
	['hindenburg', new File([hindenburgSession()], 'Dialogue.nhsx')],
	['protools', new File([proToolsFixture()], 'Dialogue.ptx')],
] as const) test(`${format} Clip Relink reuses the known mono clock and width of a matched WAV before the first cut`, async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const opened: unknown = await controller.actions.project.openInterchange(edit, { mediaFiles: [media('voice.wav', 9_000)] });
	assert.ok(opened && typeof opened === 'object' && 'report' in opened && opened.report && typeof opened.report === 'object');
	const rows: unknown = Reflect.get(opened.report, 'items');
	assert.ok(Array.isArray(rows) && rows.some(row => row?.code === `${format}.media-missing` && row?.data?.audioEndsBeforeCuts === true));
	const before = projectOf(controller);
	const [clip] = before.clips;
	const [offline] = before.sources;
	assert.ok(clip?.kind === 'audio' && isUnboundInterchangeAudioSource(offline));
	assert.equal(writes.mock.callCount(), 0);
	assert.deepEqual([offline.sampleRate, offline.channelCount], [rate, 1]);
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames], [24_000, 24_000, 11_025, 22_050]);
	const route = before.mixer.edges.find(edge => edge.kind === 'assignment' && edge.source.kind === 'track');
	assert.deepEqual(route?.channelMap, [0, 0]);
	const { prepareReplacement, applyReplacement } = controller.actions.projectBin;
	const stage = await prepareReplacement(clip.id, media(), 'unbound-timeline-audio');
	assert.ok(stage && applyReplacement(stage.token) === clip.id);
	const rebound = projectOf(controller);
	const [source] = rebound.sources;
	const [cut] = rebound.clips;
	assert.ok(source?.kind === 'audio' && cut?.kind === 'audio');
	assert.deepEqual([source.channelCount, source.sampleRate, source.frameCount, cut.sourceStartFrame, cut.sourceDurationFrames], [1, rate, rate, 11_025, 22_050]);
	assert.deepEqual(rebound.mixer, before.mixer);
	const [plane] = await readCustodyPcm(store, source);
	assert.equal(plane?.length, mono.length);
	assert.equal(plane?.findIndex((value, frame) => !Object.is(value, mono[frame])), -1);
	controller.actions.edit.undo();
	assert.deepEqual(controller.project?.clips, before.clips);
	assert.deepEqual(controller.project?.sources, before.sources);
});

test('a short matched file cannot override a conflicting authored source layout', async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const input = new File([hindenburgSession().replace('Duration="01.000"', 'Duration="01.000" Channels="2"')], 'Authored stereo.nhsx');
	await controller.actions.project.openInterchange(input, { mediaFiles: [media('voice.wav', 9_000)] });
	const [source] = projectOf(controller).sources;
	assert.ok(isUnboundInterchangeAudioSource(source));
	assert.deepEqual([source.sampleRate, source.channelCount], [48_000, 2]);
	assert.equal(writes.mock.callCount(), 0);
});

test('a short matched file cannot override the FCPXML native source rate', async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const xml = `<fcpxml><resources><format id="format" frameDuration="1/24s"/>
		<asset id="voice" hasAudio="1" audioChannels="1" audioRate="48000" duration="1s" src="voice.wav"/>
		</resources><project name="Original rate"><sequence format="format" audioRate="48k"><spine>
		<asset-clip ref="voice" start="1/4s" duration="1/2s"/></spine></sequence></project></fcpxml>`;
	await controller.actions.project.openInterchange(new File([xml], 'Original rate.fcpxml'), { mediaFiles: [media('voice.wav', 9_000)] });
	const [source] = projectOf(controller).sources;
	assert.ok(isUnboundInterchangeAudioSource(source));
	assert.deepEqual([source.sampleRate, source.channelCount], [48_000, 1]);
	assert.equal(writes.mock.callCount(), 0);
});

const time = (value: number) => ({ OTIO_SCHEMA: 'RationalTime.1', rate: 24, value });
const range = (start: number, duration: number) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: time(start), duration: time(duration) });
const reference = (target_url: string, name: string) => ({ OTIO_SCHEMA: 'Clip.1', name, source_range: range(6, 12),
	media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url, name, available_range: range(0, 24) } });
const otio = (children = [reference('voice.wav', 'alias.wav')]) => new File([JSON.stringify({ OTIO_SCHEMA: 'Timeline.1', name: 'Short media',
	tracks: { OTIO_SCHEMA: 'Stack.1', children: children.map(child => ({ OTIO_SCHEMA: 'Track.1', kind: 'Audio', children: [child] })) } })], 'Short media.otio');

test('short companion proofs are kept per source and do not leave a known native clock or width provisional', async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const children = [reference('voice.wav', 'alias.wav'), reference('other.wav', 'Other')];
	await controller.actions.project.openInterchange(otio(children), { mediaFiles: [media('voice.wav', 9_000, 2)] });
	const before = projectOf(controller);
	const [known, unknown] = before.sources;
	assert.ok(isUnboundInterchangeAudioSource(known) && isUnboundInterchangeAudioSource(unknown));
	assert.deepEqual([known.sampleRate, known.channelCount, unknown.sampleRate, unknown.channelCount], [rate, 2, 48_000, 2]);
	assert.ok(!('sourceClockIsPlaceholder' in known.opaqueExtensions['soundscaper.interchange']));
	assert.ok(!('importedStereoAssignments' in known.opaqueExtensions['soundscaper.interchange']));
	assert.ok('sourceClockIsPlaceholder' in unknown.opaqueExtensions['soundscaper.interchange']);
	assert.ok('importedStereoAssignments' in unknown.opaqueExtensions['soundscaper.interchange']);
	assert.equal(writes.mock.callCount(), 0);
});

test('disagreeing short aliases leave provisional geometry and a complete alias remains eligible', async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	const short = media('voice.wav', 9_000);
	for (const competing of [media('alias.wav', 9_000, 3), media('alias.wav', 9_000, 1, 48_000)]) {
		await controller.actions.project.openInterchange(otio(), { mediaFiles: [short, competing] });
		const [source] = projectOf(controller).sources;
		assert.ok(isUnboundInterchangeAudioSource(source));
		assert.deepEqual([source.sampleRate, source.channelCount], [48_000, 2]);
		assert.equal(writes.mock.callCount(), 0);
	}
	await controller.actions.project.openInterchange(otio(), { mediaFiles: [short, media('alias.wav')] });
	const [source] = projectOf(controller).sources;
	assert.ok(source?.kind === 'audio' && !isUnboundInterchangeAudioSource(source));
	assert.deepEqual([source.sampleRate, source.channelCount, source.frameCount], [rate, 1, rate]);
	assert.equal(writes.mock.callCount(), 1);
});

test('a short probe wider than the runtime leaves an editable offline placeholder', async context => {
	const { controller, store } = await controllerSession(context);
	const writes = context.mock.method(store, 'beginSourceWrite');
	await controller.actions.project.openInterchange(otio(), { mediaFiles: [media('voice.wav', 9_000, 33)] });
	const imported = projectOf(controller);
	const [source] = imported.sources;
	const [clip] = imported.clips;
	assert.ok(isUnboundInterchangeAudioSource(source) && clip?.kind === 'audio');
	assert.deepEqual([source.sampleRate, source.channelCount, clip.sourceStartFrame, clip.durationFrames], [48_000, 2, 12_000, 24_000]);
	assert.equal(writes.mock.callCount(), 0);
});
