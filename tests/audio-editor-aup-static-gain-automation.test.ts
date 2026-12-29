/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock } from '../src/common/editor/aup4-database.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import type { NativeAup4Client } from '../src/common/editor/controller/document/native-project-types.ts';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { validateSoundscaperProject, type SoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const rate = 48_000;
const frames = 4_096;
const stereo = [createFixtureSamples(frames, (frame) => (frame % 25 + 3) / 64),
	createFixtureSamples(frames, (frame) => (frame % 37 - 18) / 64)];
const media = new File([Uint8Array.from(encodeWav(stereo, { sampleRate: rate, float: true }))], 'Dialogue.wav', { type: 'audio/wav' });

function projectOf(controller: { readonly project?: unknown }) {
	const { project } = controller;
	assert.ok(validateSoundscaperProject(project));
	return project;
}

function programmeTrack(project: SoundscaperProject) {
	const [clip] = project.clips;
	assert.ok(clip?.kind === 'audio');
	const track = project.tracks.find(track => track.type === 'audio' && track.clipIds.includes(clip.id));
	assert.ok(track?.type === 'audio');
	return track;
}

for (const generation of ['aup3', 'aup4'] as const) for (const clipGain of [1, .5]) test(`${generation} portable Save preserves a constant track gain lane with clip gain ${String(clipGain)}`, async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const validate = generation === 'aup3' ? prepareAup3PortableExport : prepareAup4PortableExport;
	const initialize = generation === 'aup3' ? initializeAup3Database : initializeAup4Database;
	let database = new SQL.Database();
	const entry = { projectId: 'native', database, pool: null, targetGeneration: generation };
	const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
	const operation = { id: 'save', checkCancelled() {}, progress() {} };
	const client: NativeAup4Client = { ...createFixture().runtime.createAup4Client({}),
		async create() { database.close(); database = new SQL.Database(); initialize(database); entry.database = database; },
		async writeSnapshot(_id, project, sources) {
			const { snapshotId } = writer.begin({ projectId: entry.projectId, project, autosave: false }, operation);
			for await (const source of sources) writer.appendSource({ projectId: entry.projectId, snapshotId, source }, operation);
			return writer.finalize({ projectId: entry.projectId, snapshotId }, operation);
		},
		async export() { return { bytes: database.export(), validation: { ...validate(database) } }; },
	};
	context.after(() => database.close());
	const { controller } = await controllerSession(context, { engine, engineFactory: native.createEngine, aup4Client: client });
	await controller.actions.project.importFiles([media]);
	const [clip] = projectOf(controller).clips;
	assert.ok(clip?.kind === 'audio');
	await controller.actions.edit.commit({ type: 'clip/update', clipId: clip.id, changes: { fadeInFrames: 0, fadeOutFrames: 0, gain: clipGain } });
	const track = programmeTrack(projectOf(controller));
	const gainAddress = { kind: 'strip', strip: { kind: 'track', id: track.id }, parameterId: 'gain' } as const;
	const setFader = async (value: number) => {
		controller.actions.mixer.beginParameterGesture(gainAddress);
		controller.actions.mixer.previewParameterGesture(gainAddress, value);
		await controller.actions.mixer.commitParameterGesture(gainAddress, value);
	};
	await setFader(.75);
	const lane = { id: 'voice-gain', address: gainAddress, timebase: 'absolute-samples', points: [{ id: 'start', position: 0, value: .25 }], segments: [] };
	await controller.actions.edit.commit({ type: 'automation-lane/set', laneId: lane.id, expected: null, lane });
	const original = projectOf(controller);
	assert.equal(original.tracks.find(track => track.id === gainAddress.strip.id)?.gain, .75);
	assert.deepEqual(original.automationLanes[0]?.points, lane.points);
	const render = async (project: SoundscaperProject) => {
		const [source] = project.sources;
		assert.ok(source?.kind === 'audio' && source.sampleRate === rate && source.channelCount === 2);
		const renderer = native.createEngine();
		const audio = await renderer.getAudioContext({ resume: false });
		const input = audio.createBuffer(2, frames, rate);
		for (const [channel, samples] of stereo.entries()) input.getChannelData(channel).set(samples);
		renderer.loadProject(projectForRuntimeConsumers(project), new Map([[source.id, input]]));
		const output: unknown = await renderer.renderMix({ startFrame: 0, endFrame: frames });
		assert.ok(output instanceof AudioBuffer);
		return [new Float32Array(output.getChannelData(0)), new Float32Array(output.getChannelData(1))];
	};
	const exact = await render(original);
	assert.equal(exact[0]?.[512], stereo[0]![512]! * clipGain * .25);
	const save = generation === 'aup3' ? controller.actions.project.saveAup3 : controller.actions.project.saveAup4;
	const saveAndOpen = async () => {
		let bytes: ArrayBuffer | undefined;
		const result = await save({ useFileSystemAccess: false, saveFile: async request => {
			bytes = await request.blob.arrayBuffer();
			return { fileName: request.suggestedName, size: request.blob.size };
		} });
		assert.ok(result && !('cancelled' in result) && bytes instanceof ArrayBuffer);
		const opened = new SQL.Database(new Uint8Array(bytes));
		try {
			const { document } = validate(opened);
			assert.ok(document);
			const decoded = await decodeAudacityProjectTree(document.root, (id: number) => readAup4SampleBlock(opened, id), { sourceGeneration: generation });
			const [source] = decoded.sources;
			assert.deepEqual(source?.channels, stereo);
			return { project: importSoundscaperAudacityProject(decoded.project), report: result.compatibilityReport };
		} finally { opened.close(); }
	};
	const reopened = await saveAndOpen();
	assert.equal(programmeTrack(reopened.project).gain, .25);
	const report: unknown = reopened.report;
	assert.ok(report && typeof report === 'object' && 'items' in report && Array.isArray(report.items));
	const items: readonly unknown[] = report.items;
	assert.ok(items.every((item): item is Readonly<{ code: string; disposition: string }> => Boolean(item && typeof item === 'object'
		&& 'code' in item && typeof item.code === 'string' && 'disposition' in item && typeof item.disposition === 'string')));
	assert.ok(!items.some(item => item.code === 'AUTOMATION_LANES_OMITTED'));
	assert.ok(items.some(item => item.code === 'TRACK_FADER_GAIN_CONVERTED' && item.disposition === 'converted'));
	assert.deepEqual(projectOf(controller).tracks, original.tracks);
	assert.deepEqual(projectOf(controller).clips, original.clips);
	assert.deepEqual(projectOf(controller).automationLanes, original.automationLanes);
	const projected = await render(reopened.project);
	for (const [channel, plane] of projected.entries()) {
		assert.equal(plane.findIndex((value, frame) => !Object.is(value, exact[channel]?.[frame])), -1);
	}
});

const staticLane = { id: 'voice-static', address: { kind: 'strip', strip: { kind: 'track', id: 'voice' }, parameterId: 'gain' },
	timebase: 'absolute-samples', points: [{ id: 'voice-start', position: 0, value: .25 }], segments: [] };
const dynamicLane = { ...staticLane, id: 'voice-dynamic', points: [...staticLane.points, { id: 'voice-end', position: frames, value: .5 }], segments: [{ kind: 'linear' }] };
const independent = { ...dynamicLane, id: 'room-dynamic', address: { ...dynamicLane.address, strip: { kind: 'track', id: 'room' } } };

function editingFixture(automationLanes: readonly object[], sourceRate = rate, clipGain = .5) {
	const tracks = ['voice', 'room'].map(id => ({ id, name: id, gain: .75, clipIds: [`${id}-clip`] }));
	const sources = [{ id: 'pcm', name: 'Dialogue', frameCount: frames, sampleRate: sourceRate, channelCount: 2 }];
	const clips = tracks.map(({ id }) => ({ id: `${id}-clip`, sourceId: 'pcm', gain: clipGain, durationFrames: frames, sourceDurationFrames: frames }));
	return createSoundscaperProject({ sampleRate: rate, tracks, sources, clips, automationLanes });
}

test('Audacity export reports only the residual dynamic lane while preserving the isolated static fader', () => {
	const project = editingFixture([staticLane, independent]);
	const plan = createAup4ExportPlan(project);
	assert.deepEqual(plan.project.tracks.map((track: { gain: number }) => track.gain), [.25, .75]);
	const omissions = plan.compatibilityReport.items.find((item: { code: string }) => item.code === 'AUTOMATION_LANES_OMITTED');
	assert.deepEqual(omissions?.data?.laneIds, ['room-dynamic']);
	assert.match(omissions?.message ?? '', /Remaining automation curves/u);
	assert.deepEqual(project.automationLanes, [staticLane, independent]);
});

test('Audacity export retains omissions for genuine dynamics, custom routes, different clocks, or unrepresentable clip gains', () => {
	const project = editingFixture([staticLane]);
	const authoredRoute = createSoundscaperProject({ ...project, mixer: { ...project.mixer, edges: project.mixer.edges.map(edge =>
		edge.source.kind === 'track' && edge.source.id === 'voice' ? { ...edge, channelMap: [1, 0] } : edge) } });
	const masterLane = { ...dynamicLane, id: 'master-dynamic', address: { ...dynamicLane.address, strip: { kind: 'master' } } };
	for (const control of [editingFixture([dynamicLane]), editingFixture([staticLane, masterLane]), authoredRoute,
		editingFixture([staticLane], 44_100), editingFixture([staticLane], rate, 0), editingFixture([staticLane], rate, 5)]) {
		const original = structuredClone(control);
		const plan = createAup4ExportPlan(control);
		assert.deepEqual(plan.project.tracks.map((track: { gain: number }) => track.gain), [.75, .75]);
		assert.ok(plan.compatibilityReport.items.some((item: { code: string }) => item.code === 'AUTOMATION_LANES_OMITTED'));
		assert.ok(!plan.compatibilityReport.items.some((item: { code: string }) => item.code === 'TRACK_FADER_GAIN_CONVERTED'));
		assert.deepEqual(control, original);
	}
});
