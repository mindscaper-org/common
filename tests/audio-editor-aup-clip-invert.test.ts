/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { chunkGroupForModulePath, EDITOR_OPTIONAL_ARCHIVE_CHUNK_TEST } from '../scripts/lib/build-chunk-groups.mjs';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { createAudacityLiveProcessor } from '../src/common/editor/audacity-effects/live.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock } from '../src/common/editor/aup4-database.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import type { NativeProjectDocument } from '../src/common/editor/controller/document/native-project-types.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { createSoundscaperProject, validateSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createSoundscaperEphemeralProjectStore } from '../src/soundscaper/editor-project-store.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000;
const pcm = [
	Float32Array.of(0.125, 0, -0, -0.5),
	Float32Array.of(-0.25, -0, 0, 1),
];

test('Audacity clip Invert planning stays behind the optional archive boundary', () => {
	const path = 'src/common/editor/aup4-clip-invert-projection.ts';
	assert.ok(EDITOR_OPTIONAL_ARCHIVE_CHUNK_TEST.test(path));
	assert.equal(chunkGroupForModulePath(path), null);
});

async function stockClipRack(t: TestContext, options: {
	dryRack?: 'bypassed' | 'nonlinear';
	input?: Float32Array[];
	wetStages?: number;
	doubleStages?: number;
	trimmedReverse?: boolean;
	disabledNeighbor?: boolean;
	gainLaneOwner?: 'guide' | 'voice' | 'master';
} = {}) {
	const { input = pcm, dryRack, wetStages = 1, doubleStages = 1, trimmedReverse, disabledNeighbor, gainLaneOwner } = options;
	const source = { kind: 'audio' as const, id: 'shared-audio', sampleRate, channelCount: input.length, frameCount: input[0]!.length };
	const cut = { sourceId: source.id, sourceStartFrame: 0, durationFrames: source.frameCount, sourceDurationFrames: source.frameCount };
	const wetCut = trimmedReverse ? { ...cut, reversed: true, sourceStartFrame: 1, durationFrames: 2,
		sourceDurationFrames: 2, trimStartFrames: 1, trimEndFrames: 1 } : cut;
	const project = createSoundscaperProject({ id: 'project-a', sampleRate, sources: [source],
		clips: [
			{ ...wetCut, id: 'wet', title: 'Clip Invert', timelineStartFrame: 5 },
			{ ...cut, id: 'double', title: 'Double Invert', timelineStartFrame: 17, inverted: true },
			{ ...cut, id: 'dry', title: 'Dry Copy', timelineStartFrame: 29 },
		],
		tracks: gainLaneOwner ? [
			{ id: 'voice', name: 'Dialogue', clipIds: ['wet', 'double'] }, { id: 'guide', name: 'Guide', clipIds: ['dry'] },
		] : [{ id: 'voice', name: 'Dialogue', clipIds: ['wet', 'double', 'dry'] }],
	});
	const sender = createSoundscaperEphemeralProjectStore();
	t.after(() => sender.close());
	const audio = project.sources[0];
	assert.ok(audio?.kind === 'audio');
	const writer = await sender.beginSourceWrite(audio.storageKey, audio);
	await writer.write(input);
	await writer.commit();
	const native = createSoundscaperScapeNativeRuntime();
	const archive = await native.exportScapeProject(project, sender);
	assert.ok(archive.blob);
	const { controller } = await controllerSession(t, { scapeProjectRuntime: native });
	const file = new File([archive.blob], 'Clip Rack.sscape');
	await openWorkspaceProjectFile(controller, file, selected => controller.actions.project.openScapeFile(selected, () => assert.fail('unexpected collision')));
	for (const [clipId, stages] of [['wet', wetStages], ['double', doubleStages]] as const) {
		for (let stage = 0; stage < stages; stage += 1) {
			assert.ok(await controller.actions.effects.add({ scope: 'clip', trackId: clipId, type: 'audacity-invert' }));
		}
	}
	if (disabledNeighbor) {
		assert.ok(await controller.actions.effects.add({ scope: 'clip', trackId: 'wet', type: 'audacity-compressor',
			options: { enabled: false } }));
	}
	if (dryRack) {
		assert.ok(await controller.actions.effects.add({ scope: 'clip', trackId: 'dry', type: 'audacity-invert' }));
		if (dryRack === 'bypassed') await controller.actions.clip.update('dry', { effectsActive: false });
		else assert.ok(await controller.actions.effects.add({ scope: 'clip', trackId: 'dry', type: 'audacity-compressor' }));
	}
	if (gainLaneOwner) {
		await controller.actions.edit.commit({ type: 'automation-lane/set', laneId: 'gain-ride', expected: null, lane: {
			id: 'gain-ride', timebase: 'absolute-samples', points: [{ id: 'first-gain', position: 0, value: 0.5 }], segments: [],
			address: { kind: 'strip', strip: gainLaneOwner === 'master' ? { kind: 'master' }
				: { kind: 'track', id: gainLaneOwner }, parameterId: 'gain' },
		} });
	}
	const edited: unknown = controller.project;
	assert.ok(validateSoundscaperProject(edited));
	assert.equal(edited.clips.length, 3);
	return edited;
}

async function saveAndReadNative(project: Awaited<ReturnType<typeof stockClipRack>>, generation: 'aup3' | 'aup4', input = pcm) {
	const database = new SQL.Database();
	try {
		if (generation === 'aup3') initializeAup3Database(database);
		else initializeAup4Database(database);
		const entry = { projectId: 'native', database, pool: null, targetGeneration: generation };
		const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const context = { id: 'save', checkCancelled() {}, progress() {} };
		const validate = generation === 'aup3' ? prepareAup3PortableExport : prepareAup4PortableExport;
		let portableBytes: Uint8Array | undefined;
		const fixture = createFixture({
			getProject: () => project as unknown as NativeProjectDocument,
			loadStoredSourceChannels: async (_store, source) => {
				assert.equal(source.id, 'shared-audio');
				return input;
			},
			createAup4Client: () => ({ ...createFixture().runtime.createAup4Client({}),
				writeSnapshot: async (_id, current, sources) => {
					const { snapshotId } = writer.begin({ projectId: entry.projectId, project: current, autosave: false }, context);
					for await (const source of sources) writer.appendSource({ projectId: entry.projectId, snapshotId, source }, context);
					return writer.finalize({ projectId: entry.projectId, snapshotId }, context);
				},
				export: async () => {
					const validation = validate(database);
					portableBytes = database.export();
					return { bytes: portableBytes, validation: { ...validation } };
				},
			}),
		});
		const service = createNativeProjectService(fixture.runtime);
		const result = generation === 'aup3' ? await service.saveAup3({ useFileSystemAccess: false })
			: await service.saveAup4({ useFileSystemAccess: false });
		assert.ok(!('cancelled' in result));
		assert.ok(portableBytes);
		const reopened = new SQL.Database(portableBytes);
		try {
			const validation = validate(reopened);
			assert.ok(validation.document);
			const decoded = await decodeAudacityProjectTree(validation.document.root, (id: number) => readAup4SampleBlock(reopened, id), {
				sourceGeneration: generation,
			});
			const clips = decoded.project.clips.map(clip => {
				const source = decoded.sources.find(candidate => candidate.sourceId === clip.sourceId);
				assert.ok(source?.channels);
				return { title: clip.title, start: clip.timelineStartFrame, duration: clip.durationFrames, channels: source.channels,
					cut: [clip.sourceStartFrame, clip.sourceDurationFrames, clip.trimStartFrames, clip.trimEndFrames] };
			});
			const rawItems = result.compatibilityReport?.items ?? [];
			assert.ok(Array.isArray(rawItems));
			const items = rawItems.map((item: unknown) => {
				assert.ok(item && typeof item === 'object' && 'code' in item && 'severity' in item && 'disposition' in item && 'scope' in item);
				return item;
			});
			return { clips, items };
		} finally { reopened.close(); }
	} finally { database.close(); }
}

function liveInvertStages(input: Float32Array[], count: number) {
	let signal = input;
	for (let stage = 0; stage < count; stage += 1) {
		const output = signal.map(channel => new Float32Array(channel.length));
		createAudacityLiveProcessor('audacity-invert', sampleRate).process(signal, output);
		signal = output;
	}
	return signal;
}

test('ordinary clip Invert reaches both native Audacity copies with exact live polarity and shared-source isolation', async t => {
	const snapshot = await stockClipRack(t);
	const [wet, double] = snapshot.clips;
	assert.ok(wet?.kind === 'audio' && double?.kind === 'audio');
	const before = structuredClone(snapshot);
	const originalPcm = pcm.map(channel => channel.slice());
	const audibleWet = liveInvertStages(pcm, 1);
	const audibleDouble = liveInvertStages(pcm.map(channel => channel.map(sample => -sample)), 1);
	for (const generation of ['aup3', 'aup4'] as const) {
		const result = await saveAndReadNative(snapshot, generation);
		assert.deepEqual(result.clips.map(clip => clip.channels), [audibleWet, audibleDouble, pcm]);
		assert.equal(result.items.some(item => item.code === 'CLIP_EFFECTS_OMITTED'), false);
		const conversions = result.items.filter(item => item.code === 'CLIP_INVERT_RENDERED');
		assert.deepEqual(conversions.map(({ severity, disposition, scope }) => [severity, disposition, scope]), [
			['info', 'converted', { kind: 'clip', trackId: 'voice', clipId: 'wet', effectId: wet.effects?.[0]?.id }],
			['info', 'converted', { kind: 'clip', trackId: 'voice', clipId: 'double', effectId: double.effects?.[0]?.id }],
		]);
		assert.deepEqual(result.clips.map(({ title, start, duration }) => [title, start, duration]), [
			['Clip Invert', 5, 4], ['Double Invert', 17, 4], ['Dry Copy', 29, 4],
		]);
	}
	assert.deepEqual(snapshot, before);
	assert.deepEqual(pcm, originalPcm);
});

for (const gainLaneOwner of ['guide', 'voice', 'master'] as const) test(`native clip Invert export with ${gainLaneOwner} gain automation`, async t => {
	const snapshot = await stockClipRack(t, { gainLaneOwner, wetStages: 2, doubleStages: 3 });
	assert.equal(snapshot.automationLanes.length, 1);
	const before = structuredClone(snapshot);
	const voiceInverted = pcm.map(channel => channel.map(sample => -sample));
	const projectClipInvert = gainLaneOwner === 'guide';
	for (const generation of ['aup3', 'aup4'] as const) {
		const result = await saveAndReadNative(snapshot, generation);
		assert.deepEqual(result.clips.map(clip => clip.channels), projectClipInvert
			? [liveInvertStages(pcm, 2), liveInvertStages(voiceInverted, 3), pcm] : [pcm, voiceInverted, pcm]);
		assert.ok(result.items.some(item => item.code === 'AUTOMATION_LANES_OMITTED' && item.severity === 'warning'));
		assert.equal(result.items.some(item => item.code === 'CLIP_EFFECTS_OMITTED'), !projectClipInvert);
		assert.equal(result.items.filter(item => item.code === 'CLIP_INVERT_RENDERED').length, projectClipInvert ? 5 : 0);
	}
	assert.deepEqual(snapshot, before);
});

for (const rack of ['bypassed', 'nonlinear'] as const) test(`an unsupported ${rack} clip rack keeps its own omission warning`, async t => {
	const snapshot = await stockClipRack(t, { dryRack: rack });
	for (const generation of ['aup3', 'aup4'] as const) {
		const result = await saveAndReadNative(snapshot, generation);
		assert.ok(result.items.some(item => item.code === 'CLIP_EFFECTS_OMITTED'));
		assert.equal(result.items.filter(item => item.code === 'CLIP_INVERT_RENDERED').length, 2);
		assert.deepEqual(result.clips.find(clip => clip.title === 'Dry Copy')?.channels, pcm);
	}
});

test('silent clip Invert variants retain negative zero even when two polarity stages cancel', async t => {
	const silence = [Float32Array.of(0, -0, -0, 0)];
	const snapshot = await stockClipRack(t, { input: silence });
	for (const generation of ['aup3', 'aup4'] as const) {
		const result = await saveAndReadNative(snapshot, generation, silence);
		const negativeZero = [Float32Array.of(-0, -0, -0, -0)];
		assert.deepEqual(result.clips.map(clip => clip.channels), [negativeZero, negativeZero, silence]);
	}
});

for (const { wetStages, doubleStages, disabledNeighbor } of [
	{ wetStages: 1, doubleStages: 1, disabledNeighbor: false },
	{ wetStages: 3, doubleStages: 2, disabledNeighbor: false },
	{ wetStages: 2, doubleStages: 3, disabledNeighbor: true },
]) test(`Audacity trims and reopens ${String(wetStages)} reversed and ${String(doubleStages)} authored-polarity Inverts`, async t => {
	const snapshot = await stockClipRack(t, { trimmedReverse: true, wetStages, doubleStages, disabledNeighbor });
	const snapshotBefore = structuredClone(snapshot);
	const originalPcm = pcm.map(channel => channel.slice());
	const expectedWet = liveInvertStages(pcm.map(channel => channel.slice().reverse()), wetStages);
	const expectedDouble = liveInvertStages(pcm.map(channel => channel.map(sample => -sample)), doubleStages);
	const stages = snapshot.clips.flatMap(clip => clip.kind === 'audio'
		? (clip.effects ?? []).filter(effect => effect.type === 'audacity-invert').map(effect => effect.id) : []);
	assert.equal(stages.length, wetStages + doubleStages);
	for (const generation of ['aup3', 'aup4'] as const) {
		const result = await saveAndReadNative(snapshot, generation);
		assert.deepEqual(result.clips.map(clip => clip.channels), [expectedWet, expectedDouble, pcm]);
		assert.deepEqual(result.clips.map(({ title, start, duration, cut }) => [title, start, duration, cut]), [
			['Clip Invert', 5, 2, [1, 2, 1, 1]], ['Double Invert', 17, 4, [0, 4, 0, 0]], ['Dry Copy', 29, 4, [0, 4, 0, 0]],
		]);
		const reportedStages = result.items.filter(item => item.code === 'CLIP_INVERT_RENDERED').map(({ scope }) => {
			assert.ok(scope && typeof scope === 'object' && 'effectId' in scope);
			return scope.effectId;
		});
		assert.deepEqual(reportedStages, stages);
		assert.equal(result.items.some(item => item.code === 'CLIP_EFFECTS_OMITTED'), disabledNeighbor);
	}
	assert.deepEqual(snapshot, snapshotBefore);
	assert.deepEqual(pcm, originalPcm);
});
