/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { chunkGroupForModulePath, EDITOR_OPTIONAL_ARCHIVE_CHUNK_TEST } from '../scripts/lib/build-chunk-groups.mjs';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { createAudacityLiveProcessor } from '../src/common/editor/audacity-effects/live.js';
import { createAup4Client } from '../src/common/editor/aup4-client.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock } from '../src/common/editor/aup4-database.js';
import { AUP4_41_USER_VERSION, AUP4_USER_VERSION } from '../src/common/editor/aup4-profile-values.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import type { NativeProjectDocument } from '../src/common/editor/controller/document/native-project-types.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createSoundscaperProject, validateSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createSoundscaperEphemeralProjectStore } from '../src/soundscaper/editor-project-store.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { MockOfflineAudioContext, mockParamValueAtTime } from './helpers/audio-editor-runtime-harness.js';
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
	assert.equal(chunkGroupForModulePath('src/common/editor/controller/document/internal/native-project/audacity-clip-invert-edge-render.ts'), null);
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

async function saveAndReadNative(project: Awaited<ReturnType<typeof stockClipRack>>, generation: 'aup3' | 'aup4', input = pcm,
	store?: Awaited<ReturnType<typeof controllerSession>>['store'], editableFades = false) {
	const database = new SQL.Database();
	let workerClient: ReturnType<typeof createAup4Client> | undefined;
	try {
		if (generation === 'aup3') initializeAup3Database(database);
		else initializeAup4Database(database);
		const entry = { projectId: 'native', database, pool: null, targetGeneration: generation };
		const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const context = { id: 'save', checkCancelled() {}, progress() {} };
		const snapshotMethods = {
			'begin-snapshot': writer.begin, 'append-snapshot-source': writer.appendSource,
			'finalize-snapshot': writer.finalize, 'abort-snapshot': writer.abort,
		};
		const calls: string[] = [];
		const worker = Object.assign(new EventTarget(), {
			postMessage({ id, type, args }: { id: string; type: keyof typeof snapshotMethods; args: unknown }, transfer: Transferable[]) {
				calls.push(type);
				const request = structuredClone(args, { transfer });
				queueMicrotask(() => {
					try {
						const result = snapshotMethods[type](request, { ...context, id });
						worker.dispatchEvent(new MessageEvent('message', { data: { id, result } }));
					} catch (error) {
						assert.ok(error instanceof Error);
						worker.dispatchEvent(new MessageEvent('message', { data: { id, error: { message: error.message } } }));
					}
				});
			},
		});
		workerClient = createAup4Client({ worker: worker as unknown as Worker });
		const client = workerClient;
		const userVersion = editableFades ? AUP4_41_USER_VERSION : AUP4_USER_VERSION;
		const validate = generation === 'aup3' ? prepareAup3PortableExport
			: (db: typeof database) => prepareAup4PortableExport(db, { userVersion });
		let portableBytes: Uint8Array | undefined;
		const fixture = createFixture({
			getProject: () => project as unknown as NativeProjectDocument,
			store: store ?? { ...createFixture().runtime.store, estimateStorage: async () => ({ usage: 0, quota: 64 * 1024 * 1024 }) },
			loadStoredSourceChannels: async (_store, source) => {
				assert.equal(source.id, 'shared-audio');
				return input;
			},
			createAup4Client: () => ({ ...createFixture().runtime.createAup4Client({}),
				writeSnapshot: async (_id, current, sources, options) => {
					const result = await client.writeSnapshot(entry.projectId, current, sources, { ...options, autosave: false });
					assert.ok(result && typeof result === 'object' && 'compatibilityReport' in result);
					return { compatibilityReport: result.compatibilityReport };
				},
				export: async () => {
					const validation = validate(database);
					portableBytes = database.export();
					return { bytes: portableBytes, validation: { ...validation } };
				},
			}),
		});
		fixture.replaceProject(project.id);
		const service = createNativeProjectService(fixture.runtime);
		const result = generation === 'aup3' ? await service.saveAup3({ useFileSystemAccess: false })
			: await service.saveAup4({ useFileSystemAccess: false, editableFades });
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
					cut: [clip.sourceStartFrame, clip.sourceDurationFrames, clip.trimStartFrames, clip.trimEndFrames],
					fades: [clip.fadeInFrames ?? 0, clip.fadeOutFrames ?? 0] };
			});
			const rawItems = result.compatibilityReport?.items ?? [];
			assert.ok(Array.isArray(rawItems));
			const items = rawItems.map((item: unknown) => {
				assert.ok(item && typeof item === 'object' && 'code' in item && 'severity' in item && 'disposition' in item && 'scope' in item);
				return item;
			});
			return { clips, items, calls };
		} finally { reopened.close(); }
	} finally { workerClient?.dispose(); database.close(); }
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

test('ordinary WAV import fades and live Invert survive native Audacity export', async t => {
	const { controller, store } = await controllerSession(t);
	const input = Float32Array.from({ length: 4800 }, (_, index) => pcm[0]![index % pcm[0]!.length]!);
	const bytes = Uint8Array.from(encodeWav([input], { sampleRate, float: true }));
	await controller.actions.project.importFiles([new File([bytes], 'Clip polarity.wav', { type: 'audio/wav' })]);
	const clip = controller.project?.clips[0];
	assert.ok(clip?.kind === 'audio');
	assert.ok(await controller.actions.effects.add({ scope: 'clip', trackId: clip.id, type: 'audacity-invert' }));
	const snapshot: unknown = controller.project;
	assert.ok(validateSoundscaperProject(snapshot));
	assert.deepEqual([clip.fadeInFrames, clip.fadeOutFrames, clip.fadeInShape, clip.fadeOutShape], [96, 96, 1, 1]);
	const preserved = structuredClone(snapshot);
	const fades: Float32Array[] = [];
	let failRenderer = false;
	class FadeContext extends MockOfflineAudioContext {
		async startRendering() {
			if (failRenderer) throw new DOMException('No smoother available', 'NotSupportedError');
			const source = this.bufferSources[0];
			assert.ok(source?.buffer);
			assert.equal(this.length, 96);
			const output = this.createBuffer(this.numberOfChannels, this.length, this.sampleRate);
			for (let channel = 0; channel < this.numberOfChannels; channel += 1) {
				const rendered = output.getChannelData(channel);
				rendered.set(source.buffer.getChannelData(channel).map((sample: number, frame: number) => {
					let gain = source.connections[0];
					let value = sample;
					while (gain?.kind === 'gain') {
						value = Math.fround(value * mockParamValueAtTime(gain.gain, frame / this.sampleRate));
						gain = gain.connections[0];
					}
					return value;
				}));
				fades.push(rendered.slice());
			}
			return output;
		}
	}
	const originalContext = Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext');
	Object.defineProperty(globalThis, 'OfflineAudioContext', { value: FadeContext, configurable: true });
	t.after(() => {
		if (originalContext) Object.defineProperty(globalThis, 'OfflineAudioContext', originalContext);
		else Reflect.deleteProperty(globalThis, 'OfflineAudioContext');
	});
	for (const generation of ['aup3', 'aup4'] as const) {
		fades.length = 0;
		const result = await saveAndReadNative(snapshot, generation, [input], store);
		assert.deepEqual(fades.map(fade => fade.length), [96, 96]);
		const expected = input.slice();
		expected.set(fades[0]!);
		expected.set(fades[1]!, expected.length - 96);
		assert.deepEqual(result.clips[0]?.channels, liveInvertStages([expected], 1));
		assert.deepEqual(result.clips[0]?.cut, [0, input.length, 0, 0]);
		assert.deepEqual(result.clips[0]?.fades, [0, 0]);
		assert.ok(result.items.some(item => item.code === 'CLIP_INVERT_RENDERED'));
		assert.ok(result.items.some(item => item.code === 'CLIP_FADES_BAKED_FOR_INVERT' && item.severity === 'warning'));
		assert.equal(result.items.some(item => item.code === 'CLIP_EFFECTS_OMITTED'), false);
	}
	const editable = await saveAndReadNative(snapshot, 'aup4', [input], store, true);
	assert.deepEqual(editable.clips[0]?.channels, [input]);
	assert.deepEqual(editable.clips[0]?.fades, [96, 96]);
	assert.ok(editable.items.some(item => item.code === 'CLIP_EFFECTS_OMITTED'));
	assert.equal(editable.items.some(item => item.code === 'CLIP_FADES_BAKED_FOR_INVERT'), false);
	failRenderer = true;
	const fallback = await saveAndReadNative(snapshot, 'aup3', [input], store);
	assert.ok(fallback.calls.includes('abort-snapshot'));
	assert.ok(fallback.items.some(item => item.code === 'CLIP_EFFECTS_OMITTED'));
	assert.equal(fallback.items.some(item => item.code === 'CLIP_FADES_BAKED_FOR_INVERT'), false);
	assert.deepEqual(snapshot, preserved);
});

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
