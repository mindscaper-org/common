/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAup3Fixture, createAup3ProjectData } from './aup3-fixture.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { audacityXmlAttribute, audacityXmlChildren, encodeAudacityBinaryXml } from '../src/common/editor/audacity-binary-xml.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import {
	initializeAup4Database, insertAup4SampleBlock, prepareAudacitySerializedDatabase, prepareAup4PortableExport,
	readAup4SampleBlock, upgradeAudacityProjectDatabase, writeAup4Document,
} from '../src/common/editor/aup4-database.js';
import { planAudacitySampleBlockStorage } from '../src/common/editor/aup4-import-block-storage.ts';
import type { Aup4ImportSourcePlan } from '../src/common/editor/aup4-import-plan.ts';
import { readAup4ImportSamples } from '../src/common/editor/aup4-import-sample-reader.ts';
import { AUP4_AUDACITY_VERSION, AUP4_BINARY_XML_VERSION } from '../src/common/editor/aup4-profile-values.js';
import { retainedAup4BinClips } from '../src/common/editor/aup4-pre-origin.ts';
import { createAup4SampleBlock } from '../src/common/editor/aup4-sample-block.js';
import { decodeAudacitySampleBlock } from '../src/common/editor/audacity-sample-block.js';
import { Aup4WorkerImportSession } from '../src/common/editor/aup4-worker-import-session.ts';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import type { NativeAup4Client } from '../src/common/editor/controller/document/native-project-types.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

type Generation = 'aup3' | 'aup4';
const projectRate = 8_000;
const trackRate = 48_000;
const short = { name: 'Two native samples', offset: .25003125, samples: [.375, -.5] };
const normal = { name: 'Neighboring audio', offset: .5, samples: createFixtureArray(60, (frame) => (frame % 8) / 8) };

async function fixture(generation: Generation) {
	const options = { sampleRate: projectRate, tracks: [
		{ name: 'Original audio', rate: trackRate, clips: [short, normal] }, { name: 'Empty native track', clips: [] },
	] };
	const native = await createAup3Fixture({ SQL, ...options });
	if (generation === 'aup3') return new File([Uint8Array.from(native)], 'Two native samples.aup3');
	const legacy = new SQL.Database(prepareAudacitySerializedDatabase(native));
	const modern = new SQL.Database();
	try {
		const { document: { root } } = upgradeAudacityProjectDatabase(legacy).validation;
		for (const [name, value] of [['version', AUP4_BINARY_XML_VERSION], ['audacityversion', AUP4_AUDACITY_VERSION]] as const) {
			const index = root.content.findIndex((entry: { kind: string; name?: string }) => entry.kind === 'attribute' && entry.name === name);
			assert.ok(index >= 0);
			root.content[index] = { kind: 'attribute', name, type: 'string', value };
		}
		initializeAup4Database(modern);
		for (const block of createAup3ProjectData(options).sampleBlocks) {
			assert.equal(insertAup4SampleBlock(modern, createAup4SampleBlock(Float32Array.from(block.samples))), block.id);
		}
		writeAup4Document(modern, encodeAudacityBinaryXml(root), { autosave: false });
		assert.ok(prepareAup4PortableExport(modern).document);
		return new File([Uint8Array.from(modern.export())], 'Two native samples.aup4');
	} finally { legacy.close(); modern.close(); }
}

function assertPortableClips(database: InstanceType<typeof SQL.Database>, generation: Generation) {
	const { document: verified } = generation === 'aup3' ? prepareAup3PortableExport(database) : prepareAup4PortableExport(database);
	assert.ok(verified);
	const tracks = audacityXmlChildren(verified.root, 'wavetrack');
	assert.deepEqual(tracks.map((node: unknown) => audacityXmlAttribute(node, 'name')), ['Original audio', 'Empty native track']);
	const [track] = tracks;
	assert.equal(audacityXmlAttribute(track, 'rate'), trackRate);
	for (const [index, node] of audacityXmlChildren(track, 'waveclip').entries()) {
		const expected = [short, normal][index];
		assert.ok(expected);
		assert.equal(audacityXmlAttribute(node, 'name'), expected.name);
		assert.equal(audacityXmlAttribute(node, 'offset'), expected.offset);
		assert.equal(audacityXmlAttribute(node, 'trimLeft'), 0);
		assert.equal(audacityXmlAttribute(node, 'trimRight'), 0);
		assert.equal(audacityXmlAttribute(node, 'clipStretchRatio'), 1);
		const [sequence] = audacityXmlChildren(node, 'sequence');
		assert.equal(audacityXmlAttribute(sequence, 'numsamples'), expected.samples.length);
		const [waveblock] = audacityXmlChildren(sequence, 'waveblock');
		const block = readAup4SampleBlock(database, Number(audacityXmlAttribute(waveblock, 'blockid')));
		assert.ok(block);
		assert.deepEqual(decodeAudacitySampleBlock(block.samples, block.sampleformat), Float32Array.from(expected.samples));
	}
	assert.equal(audacityXmlChildren(track, 'waveclip').length, 2);
}

function assertProjectLayout(value: unknown) {
	assert.ok(validateSoundscaperProject(value));
	assert.equal(value.sampleRate, projectRate);
	assert.deepEqual(value.tracks.map(track => track.name), ['Original audio', 'Empty native track']);
	assert.deepEqual(value.clips.map(clip => clip.title), [normal.name]);
	const normalClip = value.clips[0];
	assert.ok(normalClip?.kind === 'audio');
	assert.equal(normalClip.timelineStartFrame, normal.offset * projectRate);
	assert.equal(normalClip.durationFrames, 10);
	const neighboringSource = value.sources.find(source => source.id === normalClip.sourceId);
	assert.ok(neighboringSource?.kind === 'audio');
	const retained = value.projectBin.clips.find(clip => clip.title === short.name);
	assert.ok(retained?.kind === 'audio', 'the native clip has two readable samples and needs a lossless non-timeline carrier');
	assert.ok(retained.opaqueExtensions?.aup4PositiveSubFrame);
	assert.ok(retainedAup4BinClips(value).has(retained.id));
	const retainedSource = value.sources.find(source => source.id === retained.sourceId);
	assert.ok(retainedSource?.kind === 'audio');
	assert.equal(retainedSource.sampleRate, trackRate);
	return { project: value, retained, neighboringSource, retainedSource };
}

for (const generation of ['aup3', 'aup4'] as const) for (const streamed of [false, true]) {
	test(`File Open retains positive sub-frame audio for native Save and reopen (${generation}, streamed ${String(streamed)})`, async context => {
		const selected = await fixture(generation);
		const target = generation === 'aup3' ? 'aup4' : 'aup3';
		const portable = new SQL.Database();
		if (target === 'aup3') initializeAup3Database(portable);
		else initializeAup4Database(portable);
		const entry = { projectId: 'native-copy', database: portable, pool: null, targetGeneration: target };
		const snapshots = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const operation = { id: 'snapshot', checkCancelled() {}, progress() {} };
		let database: InstanceType<typeof SQL.Database> | null = null;
		let worker: Aup4WorkerImportSession | null = null;
		let openedGeneration: Generation = generation;
		let archive: File | undefined;
		let warnings: readonly string[] = [];
		context.after(() => { database?.close(); portable.close(); });
		const client: NativeAup4Client = {
			...createFixture().runtime.createAup4Client({}),
			async openFile(_id, file) {
				assert.ok(file instanceof File);
				database = new SQL.Database(prepareAudacitySerializedDatabase(new Uint8Array(await file.arrayBuffer())));
				const { validation } = upgradeAudacityProjectDatabase(database);
				assert.ok(validation.document);
				assert.equal(validation.readOnly, false);
				openedGeneration = validation.summary.xmlVersion === AUP4_BINARY_XML_VERSION ? 'aup4' : 'aup3';
				return { readOnly: validation.readOnly, sourceGeneration: openedGeneration };
			},
			async decode() {
				const source = database;
				assert.ok(source);
				const { document } = upgradeAudacityProjectDatabase(source).validation;
				const decoded = await decodeAudacityProjectTree(document.root, (id: number) => readAup4SampleBlock(source, id), { sourceGeneration: openedGeneration });
				warnings = decoded.warnings;
				return { ...decoded, sources: decoded.sources.map(({ sourceId, sampleRate, channels }) => {
					assert.ok(channels);
					return { sourceId, sampleRate, channels };
				}) };
			},
			async writeSnapshot(_id, project, sources) {
				const { snapshotId } = snapshots.begin({ projectId: entry.projectId, project, autosave: false }, operation);
				for await (const source of sources) snapshots.appendSource({ projectId: entry.projectId, snapshotId, source }, operation);
				return snapshots.finalize({ projectId: entry.projectId, snapshotId }, operation);
			},
			async export() {
				const validation = target === 'aup3' ? prepareAup3PortableExport(portable) : prepareAup4PortableExport(portable);
				return { bytes: portable.export(), validation: { ...validation } };
			},
			async close() { await worker?.close(); worker = null; database?.close(); database = null; },
		};
		if (streamed) {
			client.planImport = async (id, options) => {
				const source = database;
				assert.ok(source);
				const { document } = upgradeAudacityProjectDatabase(source).validation;
				const [audioTrack] = audacityXmlChildren(document.root, 'wavetrack');
				const [nativeClip] = audacityXmlChildren(audioTrack, 'waveclip');
				const [sequence] = audacityXmlChildren(nativeClip, 'sequence');
				assert.equal(audacityXmlAttribute(nativeClip, 'offset'), short.offset);
				assert.equal(audacityXmlAttribute(sequence, 'numsamples'), 2);
				assert.equal(Number(audacityXmlAttribute(audioTrack, 'rate')), trackRate);
				const planned = await decodeAudacityProjectTree(document.root, () => assert.fail('Unexpected eager read'),
					{ sourceGeneration: openedGeneration, planAudio: true });
				warnings = planned.warnings;
				const plans = planned.sources as Aup4ImportSourcePlan[];
				const sampleBlockStorage = options.preserveSampleBlocks
					? planAudacitySampleBlockStorage(plans, `${id}-sample-blocks`)
					: null;
				worker = new Aup4WorkerImportSession(sampleBlockStorage?.backingSources ?? plans,
					(block, offset, frames) => readAup4ImportSamples(source, block, offset, frames));
				return { ...planned, sources: [], ...(sampleBlockStorage ? { sampleBlockStorage } : {}) };
			};
			client.readSourceChunks = async function* (_id, sourceId, options) {
				assert.ok(worker);
				for (let index = 0;; index += 1) {
					const chunk = await worker.next(sourceId, index, () => options.signal.throwIfAborted());
					if (chunk.done) return;
					yield chunk.channels;
				}
			};
		}
		const fileService = {
			...createAudioEditorFileService(),
			prepareSave: async () => ({ mode: 'blob' as const, target: { browserDownload: true }, fileName: 'Saved.sscape' }),
			saveFile: async (request: unknown) => {
				assert.ok(request && typeof request === 'object' && 'blob' in request && request.blob instanceof Blob
					&& 'suggestedName' in request && typeof request.suggestedName === 'string');
				archive = new File([request.blob], request.suggestedName);
				return { method: 'blob' as const, fileName: request.suggestedName, size: request.blob.size };
			},
		};
		const { controller, store } = await controllerSession(context, {
			aup4Client: client, adaptAudacityProject: importSoundscaperAudacityProject,
			fileService, scapeProjectRuntime: createSoundscaperScapeNativeRuntime(),
		});
		await controller.actions.project.openAup4(selected);
		const initial = assertProjectLayout(controller.project);
		assert.ok(warnings.some(warning => warning.includes('shorter than one project frame')));
		assert.deepEqual(await readCustodyPcm(store, initial.neighboringSource), [Float32Array.from(normal.samples)]);
		assert.deepEqual(await readCustodyPcm(store, initial.retainedSource), [Float32Array.from(short.samples)]);
		assert.equal(retainedAup4BinClips({ ...initial.project, sampleRate: 16_000 }).size, 0);
		const changedClock = { ...initial.project, sources: initial.project.sources.map(source => source.id === initial.neighboringSource.id
			? { ...source, sampleRate: 24_000 } : source) };
		const omitted = createAup4ExportPlan(changedClock);
		assert.ok(omitted.compatibilityReport.items.some((item: { code: string }) => item.code === 'PROJECT_BIN_OMITTED'));
		assert.deepEqual(omitted.sources.map((variant: { inputSourceId: string }) => variant.inputSourceId), [initial.neighboringSource.id]);
		if (streamed && generation === 'aup4') {
			const saved = await controller.actions.project.saveScape({ fileName: 'Native archive', useFileSystemAccess: false });
			assert.ok('manifest' in saved && archive);
			await controller.actions.project.rename('Local change after save');
			const decisions: string[] = [];
			await controller.actions.project.openScapeFile(archive, request => { decisions.push(request.kind); return 'copy'; });
			const copied = assertProjectLayout(controller.project);
			assert.deepEqual(decisions, ['collision']);
			assert.notEqual(copied.retainedSource.id, initial.retainedSource.id);
			assert.equal(copied.retained.id, initial.retained.id);
			assert.deepEqual(await readCustodyPcm(store, copied.retainedSource), [Float32Array.from(short.samples)]);
		}
		const nativeAudio = createNodeWebAudioEngineFactory(context);
		const render = async (value: ReturnType<typeof assertProjectLayout>): Promise<Float32Array[]> => {
			const engine = nativeAudio.createEngine();
			const audio = await engine.getAudioContext({ resume: false });
			const buffers = new Map<string, AudioBuffer>();
			for (const source of [value.neighboringSource, value.retainedSource]) {
				const [channel] = await readCustodyPcm(store, source);
				assert.ok(channel);
				const buffer = audio.createBuffer(1, channel.length, source.sampleRate);
				buffer.getChannelData(0).set(channel);
				buffers.set(source.id, buffer);
			}
			engine.loadProject(projectForRuntimeConsumers(value.project), buffers);
			const output: unknown = await engine.renderMix({ startFrame: 1980, endFrame: 4014 });
			assert.ok(output instanceof AudioBuffer);
			return createFixtureArray(output.numberOfChannels, (channel) => new Float32Array(output.getChannelData(channel)));
		};
		const before = await render(assertProjectLayout(controller.project));
		assert.ok(before[0]?.subarray(0, 2020).every(sample => sample === 0));
		assert.ok(before[0]?.subarray(2020).some(sample => sample !== 0));
		let bytes: ArrayBuffer | undefined;
		const save = target === 'aup3' ? controller.actions.project.saveAup3 : controller.actions.project.saveAup4;
		const result = await save({ useFileSystemAccess: false, saveFile: async request => {
			bytes = await request.blob.arrayBuffer();
			return { fileName: request.suggestedName, size: request.blob.size };
		} });
		assert.ok(result && !('cancelled' in result) && bytes instanceof ArrayBuffer);
		const downloaded = new SQL.Database(new Uint8Array(bytes));
		try { assertPortableClips(downloaded, target); }
		finally { downloaded.close(); }
		await controller.actions.project.openAup4(new File([bytes], `Native copy.${target}`));
		const reopened = assertProjectLayout(controller.project);
		assert.deepEqual(await readCustodyPcm(store, reopened.retainedSource), [Float32Array.from(short.samples)]);
		assert.deepEqual(await render(reopened), before);
	});
}
