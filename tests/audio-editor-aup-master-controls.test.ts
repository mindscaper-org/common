/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock } from '../src/common/editor/aup4-database.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import type { Aup4CompatibilityReport } from '../src/common/editor/controller/shared/app-helpers.ts';
import { createEffect } from '../src/common/editor/effects.js';
import { withMidiClipData, withMidiTrackData } from '../src/common/editor/midi-model.ts';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { createSoundscaperProject, validateSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const RATE = 48_000;
const SAMPLES = 128;
const pcm = new Map([
	['source-a', [createFixtureSamples(SAMPLES, (i) => (i + 1) / 512), new Float32Array(SAMPLES).fill(-.125)]],
	['source-b', [new Float32Array(SAMPLES).fill(-.25), new Float32Array(SAMPLES).fill(.125)]],
]);

function programme(gain: number, mute: boolean, channels = 2) {
	return createSoundscaperProject({ id: 'master-direct-mix', sampleRate: RATE, master: { gain, mute },
		sources: ['a', 'b'].map(id => ({ id: `source-${id}`, name: `source-${id}`, sampleRate: RATE, channelCount: channels, frameCount: SAMPLES })),
		clips: ['a', 'b'].map((id, i) => ({ id: `clip-${id}`, sourceId: `source-${id}`, title: `cut-${id}`,
			timelineStartFrame: 16 + i * 64, sourceStartFrame: 8, durationFrames: 112, sourceDurationFrames: 112, trimStartFrames: 8, trimEndFrames: 8 })),
		tracks: ['a', 'b'].map((id, i) => ({ id: `track-${id}`, name: `track-${id}`, clipIds: [`clip-${id}`],
			gain: i ? .75 : .5, mute: i === 1 })),
	});
}

function exportPlan(project: ReturnType<typeof programme>): {
	readonly project: Pick<ReturnType<typeof programme>, 'tracks'>;
	readonly compatibilityReport: Aup4CompatibilityReport;
} {
	return createAup4ExportPlan(project);
}

async function reopenNative(project: ReturnType<typeof programme>, generation: 'aup3' | 'aup4',
	audio: ReadonlyMap<string, readonly Float32Array[]> = pcm) {
	const database = new SQL.Database();
	try {
		if (generation === 'aup3') initializeAup3Database(database);
		else initializeAup4Database(database);
		const entry = { projectId: 'native', database, pool: null, targetGeneration: generation };
		const snapshots = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const context = { id: 'save', checkCancelled() {}, progress() {} };
		const { snapshotId } = snapshots.begin({ projectId: entry.projectId, project, autosave: false }, context);
		for (const source of project.sources) {
			assert.ok(source.kind === 'audio');
			const channels = audio.get(source.id);
			assert.ok(channels);
			snapshots.appendSource({ projectId: entry.projectId, snapshotId, source: { sourceId: source.id, channels: channels.slice(0, source.channelCount) } }, context);
		}
		const result = snapshots.finalize({ projectId: entry.projectId, snapshotId }, context);
		const report: Aup4CompatibilityReport | null = result.compatibilityReport;
		assert.ok(report);
		const portable = new SQL.Database(database.export());
		try {
			const validation = generation === 'aup3' ? prepareAup3PortableExport(portable) : prepareAup4PortableExport(portable);
			assert.ok(validation.document);
			const decoded = await decodeAudacityProjectTree(validation.document.root, (id: number) => readAup4SampleBlock(portable, id), {
				projectId: 'reopened', sourceGeneration: generation,
			});
			const converted = importSoundscaperAudacityProject(decoded.project);
			return { project: converted, report,
				pcm: new Map<string, readonly Float32Array[]>(decoded.sources.flatMap(source => source.channels ? [[source.sourceId, source.channels]] : [])) };
		} finally { portable.close(); }
	} finally { database.close(); }
}

async function renderComparison(context: TestContext, inputs: readonly { project: ReturnType<typeof programme>; pcm: ReadonlyMap<string, readonly Float32Array[]> }[]) {
	const native = createNodeWebAudioEngineFactory(context);
	const renderer = native.createEngine();
	try {
		const audio = await renderer.getAudioContext({ resume: false });
		const rendered = [];
		for (const input of inputs) {
			const buffers = new Map<string, AudioBuffer>();
			for (const [id, channels] of input.pcm) {
				const buffer = audio.createBuffer(channels.length, channels[0]!.length, RATE);
				channels.forEach((channel, index) => buffer.getChannelData(index).set(channel));
				buffers.set(id, buffer);
			}
			renderer.loadProject(projectForRuntimeConsumers(input.project), buffers);
			const result = await renderer.renderMix({ startFrame: 0, endFrame: 224 });
			assert.ok(result instanceof AudioBuffer);
			rendered.push([new Float32Array(result.getChannelData(0)), new Float32Array(result.getChannelData(1))]);
		}
		return rendered;
	} finally { await renderer.dispose(); }
}

/** The pinned 3.7.9 and 4.0 playback gates and WaveTrack volume agree for direct neutral stereo. */
function audacityStereoPlayback(project: ReturnType<typeof programme>, samples: ReadonlyMap<string, readonly Float32Array[]>) {
	const output = [new Float32Array(224), new Float32Array(224)];
	const audio = project.tracks.filter(track => track.type === 'audio');
	const solo = audio.some(track => track.solo);
	for (const track of audio) {
		if (!track.solo && (solo || track.mute)) continue;
		assert.equal(track.pan, 0);
		const gain = Math.fround(track.gain);
		for (const clipId of track.clipIds) {
			const clip = project.clips.find(clip => clip.id === clipId);
			assert.ok(clip?.kind === 'audio' && clip.timelineStartFrame !== undefined && clip.durationFrames === clip.sourceDurationFrames);
			const start = clip.timelineStartFrame;
			const channels = samples.get(clip.sourceId);
			assert.equal(channels?.length, 2);
			for (const [channel, destination] of output.entries()) {
				const source = channels![channel]!;
				for (let frame = 0; frame < clip.sourceDurationFrames; frame++) {
					destination[start + frame] = destination[start + frame]! + Math.fround(gain * source[clip.sourceStartFrame + frame]!);
				}
			}
		}
	}
	return output;
}

function assertPlaybackSamples(actual: readonly Float32Array[], expected: readonly Float32Array[]) {
	assert.equal(actual.length, expected.length);
	for (const [channel, received] of actual.entries()) {
		const reference = expected[channel]!;
		assert.equal(received.length, reference.length);
		for (const [frame, sample] of received.entries()) {
			assert.ok(Math.abs(sample - reference[frame]!) < 1e-8, `channel ${channel}, frame ${frame}: ${sample} versus ${reference[frame]}`);
		}
	}
}

for (const generation of ['aup3', 'aup4'] as const) for (const [gain, mute] of [[.5, false], [1, true], [.5, true]] as const) {
	test(`${generation} round trip retains direct master gain ${gain} and mute ${mute} through editable native track controls`, async context => {
		const original = programme(gain, mute);
		const before = structuredClone(original);
		const reopened = await reopenNative(original, generation);
		assert.deepEqual(original, before);
		assert.deepEqual(reopened.project.tracks.map(track => [track.name, track.gain, track.mute, track.solo]),
			[['track-a', .5 * gain, mute, false], ['track-b', .75 * gain, true, false]]);
		assert.deepEqual(reopened.project.clips.map(clip => [clip.title, clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames]),
			[['cut-a', 16, 112, 8, 112], ['cut-b', 80, 112, 8, 112]]);
		for (const [index, clip] of reopened.project.clips.entries()) {
			const samples = reopened.pcm.get(clip.sourceId);
			assert.deepEqual(samples, pcm.get(index === 0 ? 'source-a' : 'source-b'));
		}
		const items = new Map(reopened.report.items.map(item => [item.code, item.disposition]));
		assert.equal(items.get('MASTER_GAIN_CONVERTED'), gain === 1 ? undefined : 'converted');
		assert.equal(items.get('MASTER_MUTE_CONVERTED'), mute ? 'converted' : undefined);
		assert.ok(!items.has('MASTER_GAIN_OMITTED') && !items.has('MASTER_MUTE_OMITTED'));
		const [expected, actual] = await renderComparison(context, [{ project: original, pcm }, reopened]);
		assert.ok(expected && actual);
		assertPlaybackSamples(actual, expected);
		assertPlaybackSamples(audacityStereoPlayback(reopened.project, reopened.pcm), expected);
		assert.equal(actual[0]!.some(sample => Math.abs(sample) >= 1e-8), !mute);
	});
}

test('ordinary master mute exports silent native tracks with imported WAV fades in both formats', async context => {
	const { controller } = await controllerSession(context);
	const stereo = [new Float32Array(4800).fill(.25), new Float32Array(4800).fill(-.125)];
	const bytes = Uint8Array.from(encodeWav(stereo, { sampleRate: RATE, float: true }));
	await controller.actions.project.importFiles([new File([bytes], 'Speech.wav', { type: 'audio/wav' })]);
	await controller.actions.mixer.updateMaster({ gain: .5, mute: true });
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	const [clip] = project.clips;
	assert.ok(clip?.kind === 'audio');
	assert.deepEqual([clip.fadeInFrames, clip.fadeOutFrames, clip.fadeInShape, clip.fadeOutShape], [96, 96, 1, 1]);
	const original = structuredClone(project);
	const audio = new Map([[clip.sourceId, stereo]]);
	const copies = [];
	for (const generation of ['aup3', 'aup4'] as const) {
		const reopened = await reopenNative(project, generation, audio);
		copies.push(reopened);
		const track = reopened.project.tracks.find(track => track.type === 'audio' && track.clipIds.length);
		assert.ok(track?.mute && !track.solo);
		assert.equal(track.gain, 1);
		assert.deepEqual(reopened.pcm.get(reopened.project.clips[0]!.sourceId), stereo);
		const reports = new Map(reopened.report.items.map(item => [item.code, item.disposition]));
		assert.equal(reports.get('MASTER_MUTE_CONVERTED'), 'converted');
		assert.equal(reports.has('MASTER_MUTE_OMITTED'), false);
		assert.equal(reports.get('MASTER_GAIN_OMITTED'), 'omitted');
	}
	const [expected, ...rendered] = await renderComparison(context, [{ project, pcm: audio }, ...copies]);
	assert.ok(expected && expected.every(channel => channel.every(sample => sample === 0)));
	for (const actual of rendered) assertPlaybackSamples(actual, expected);
	assert.deepEqual(project, original);
});

test('master mute reaches every retained overlap lane while leaving independent controls and empty tracks intact', async () => {
	const initial = programme(1, true, 1);
	const project = createSoundscaperProject({ id: initial.id, sampleRate: initial.sampleRate, master: initial.master, sources: initial.sources,
		clips: [...initial.clips, { ...initial.clips[0]!, id: 'overlap', timelineStartFrame: 40 }],
		tracks: [{ ...initial.tracks[0], clipIds: ['clip-a', 'overlap'] }, initial.tracks[1],
			{ id: 'empty', clipIds: [], gain: 4, opaqueExtensions: { aup4EmptyTrackGain: 12 } }],
	});
	const plan = exportPlan(project);
	const lanes = plan.project.tracks.filter(track => track.type === 'audio' && track.clipIds.length);
	assert.equal(lanes.length, 3);
	assert.ok(lanes.every(track => track.mute && !track.solo));
	assert.deepEqual(lanes.map(track => track.gain), [.5, .5, .75]);
	assert.ok(plan.project.tracks.some(track => track.id === 'empty' && track.gain === 4 && !track.mute && track.opaqueExtensions?.aup4EmptyTrackGain === 12));
	assert.ok(plan.compatibilityReport.items.some(item => item.code === 'MASTER_MUTE_CONVERTED'));
});

test('master conversion keeps its omissions when routing, pan, processing, automation or native gain bounds prevent it', () => {
	const direct = programme(.5, true);
	const masterWith = (options: Record<string, unknown>) => createSoundscaperProject({ ...direct, master: { ...direct.master, ...options } });
	const trackWith = (options: Record<string, unknown>) => createSoundscaperProject({ ...direct,
		tracks: [{ ...direct.tracks[0], ...options }, direct.tracks[1]] });
	const midiClip = withMidiClipData({ ...direct.clips[0], kind: 'audio' }, { version: 1,
		notes: [{ id: 'note', pitch: 60, channel: 0, startFrame: 0, durationFrames: 32, velocity: 100 }] });
	const restricted = [
		masterWith({ pan: .25 }), masterWith({ effectsActive: true, effects: [createEffect('delay')] }),
		trackWith({ pan: -.25 }), trackWith({ effectsActive: true, effects: [createEffect('delay')] }),
		createSoundscaperProject({ ...direct, mixer: { ...direct.mixer, edges: direct.mixer.edges.map(edge => edge.source.kind === 'track' ? { ...edge, level: .5 } : edge) } }),
		createSoundscaperProject({ ...direct, mixer: { ...direct.mixer, groups: [{ id: 'bus', name: 'Bus', channelCount: 2,
			color: 'blue', gain: 1, pan: 0, mute: false, solo: false, collapsed: false, effects: [], effectsActive: true }] } }),
		createSoundscaperProject({ ...direct, automationLanes: [
			{ id: 'master-gain', address: { kind: 'strip', strip: { kind: 'master' }, parameterId: 'gain' }, timebase: 'absolute-samples',
				points: [{ id: 'point', position: 0, value: .5 }], segments: [] },
		] }),
		trackWith({ solo: true }),
		createSoundscaperProject({ ...direct,
			tracks: [withMidiTrackData({ ...direct.tracks[0], type: 'audio' }, { version: 1, instrument: 'sine' }), direct.tracks[1]],
		}),
		createSoundscaperProject({ ...direct, clips: [midiClip, direct.clips[1]] }),
	];
	for (const project of restricted) {
		const { project: copy, compatibilityReport } = exportPlan(project);
		assert.equal(copy.tracks[0]?.gain, .5);
		assert.equal(copy.tracks[0]?.mute, false);
		for (const code of ['MASTER_GAIN_OMITTED', 'MASTER_MUTE_OMITTED']) assert.ok(compatibilityReport.items.some(item => item.code === code));
	}
	const beyondNative = createSoundscaperProject({ ...masterWith({ gain: 2, mute: false }), tracks: [{ ...direct.tracks[0], gain: 3 }, direct.tracks[1]] });
	const gainLimited = exportPlan(beyondNative);
	assert.equal(gainLimited.project.tracks[0]?.gain, 3);
	assert.ok(gainLimited.compatibilityReport.items.some(item => item.code === 'MASTER_GAIN_OMITTED'));
	const solo = exportPlan(trackWith({ solo: true }));
	assert.equal(solo.project.tracks[0]?.solo, true);
	assert.equal(solo.project.tracks[0]?.mute, false);
	assert.ok(solo.compatibilityReport.items.some(item => item.code === 'MASTER_GAIN_OMITTED'));
	assert.ok(solo.compatibilityReport.items.some(item => item.code === 'MASTER_MUTE_OMITTED'));
	const mono = exportPlan(programme(.5, true, 1));
	assert.equal(mono.project.tracks[0]?.gain, .5);
	assert.equal(mono.project.tracks[0]?.mute, true);
	assert.ok(mono.compatibilityReport.items.some(item => item.code === 'MASTER_GAIN_OMITTED'));
	assert.ok(mono.compatibilityReport.items.some(item => item.code === 'MASTER_MUTE_CONVERTED'));
	const atLimit = exportPlan(createSoundscaperProject({ ...beyondNative, tracks: [{ ...direct.tracks[0], gain: 2 }, direct.tracks[1]] }));
	assert.equal(atLimit.project.tracks[0]?.gain, 4);
	assert.ok(atLimit.compatibilityReport.items.some(item => item.code === 'MASTER_GAIN_CONVERTED'));
});
