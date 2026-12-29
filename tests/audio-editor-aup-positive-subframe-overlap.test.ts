/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAup3Fixture } from './aup3-fixture.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { audacityXmlAttribute, audacityXmlChildren } from '../src/common/editor/audacity-binary-xml.js';
import { decodeAudacitySampleBlock } from '../src/common/editor/audacity-sample-block.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import {
	initializeAup4Database, prepareAup4PortableExport, prepareAudacitySerializedDatabase, readAup4SampleBlock, upgradeAudacityProjectDatabase,
} from '../src/common/editor/aup4-database.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { retainedAup4BinClips } from '../src/common/editor/aup4-pre-origin.ts';
import type { NativeAup4Client } from '../src/common/editor/controller/document/native-project-types.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const projectRate = 8_000;
const trackRate = 48_000;
const normal = { name: 'Visible clip', offset: .125, samples: createFixtureArray(60, () => .125) };
const movedOffset = .25;
const movedEnd = movedOffset + normal.samples.length / trackRate;

for (const { generation, scenario, offset } of [
	{ generation: 'aup3', scenario: 'overlap', offset: .25003125 },
	{ generation: 'aup4', scenario: 'overlap', offset: .25003125 },
	{ generation: 'aup3', scenario: 'touching start', offset: movedOffset - 2 / trackRate },
	{ generation: 'aup4', scenario: 'touching end', offset: movedEnd },
] as const) test(`native export preserves a moved visible clip with a sub-frame archive nearby (${generation}, ${scenario})`, async context => {
	const archived = { name: 'Short archive', offset, samples: [.875, .75] };
	const includeArchived = scenario !== 'overlap';
	const selected = await createAup3Fixture({ SQL, sampleRate: projectRate, tracks: [
		{ name: 'Audio', rate: trackRate, clips: [normal, archived] },
	] });
	const portable = new SQL.Database();
	const certify = generation === 'aup3' ? prepareAup3PortableExport : prepareAup4PortableExport;
	if (generation === 'aup3') initializeAup3Database(portable);
	else initializeAup4Database(portable);
	const entry = { projectId: 'native', database: portable, pool: null, targetGeneration: generation };
	const writes = createAup4SnapshotWrites({ requireWritableProject: () => entry });
	const operation = { id: 'snapshot', checkCancelled() {}, progress() {} };
	let database: InstanceType<typeof SQL.Database> | null = null;
	let sourceGeneration: 'aup3' | 'aup4' = 'aup3';
	context.after(() => { database?.close(); portable.close(); });
	const client: NativeAup4Client = {
		...createFixture().runtime.createAup4Client({}),
		async openFile(_id, file) {
			assert.ok(file instanceof File);
			database = new SQL.Database(prepareAudacitySerializedDatabase(new Uint8Array(await file.arrayBuffer())));
			const { validation } = upgradeAudacityProjectDatabase(database);
			assert.equal(validation.readOnly, false);
			sourceGeneration = validation.summary.xmlVersion === '2.0.0' ? 'aup4' : 'aup3';
			return { readOnly: validation.readOnly, sourceGeneration };
		},
		async decode() {
			const source = database;
			assert.ok(source);
			const { document } = upgradeAudacityProjectDatabase(source).validation;
			const decoded = await decodeAudacityProjectTree(document.root, (id: number) => readAup4SampleBlock(source, id), { sourceGeneration });
			return { ...decoded, sources: decoded.sources.map(({ sourceId, sampleRate, channels }) => {
				assert.ok(channels);
				return { sourceId, sampleRate, channels };
			}) };
		},
		async writeSnapshot(_id, project, sources) {
			const { snapshotId } = writes.begin({ projectId: entry.projectId, project, autosave: false }, operation);
			for await (const source of sources) writes.appendSource({ projectId: entry.projectId, snapshotId, source }, operation);
			return writes.finalize({ projectId: entry.projectId, snapshotId }, operation);
		},
		async export() { return { bytes: portable.export(), validation: { ...certify(portable) } }; },
		async close() { database?.close(); database = null; },
	};
	const factory = createNodeWebAudioEngineFactory(context);
	const engine = factory.createEngine();
	const { controller, store } = await controllerSession(context, {
		engine, engineFactory: factory.createEngine, aup4Client: client, adaptAudacityProject: importSoundscaperAudacityProject,
	});
	await controller.actions.project.openAup4(new File([Uint8Array.from(selected)], 'Original.aup3'));
	const initial = controller.project;
	assert.ok(validateSoundscaperProject(initial));
	const [visible] = initial.clips;
	assert.ok(visible?.kind === 'audio');
	assert.equal(visible.timelineStartFrame, 1_000);
	assert.deepEqual(initial.projectBin.clips.map(clip => clip.title), [archived.name]);
	await controller.actions.edit.commit({ type: 'clip/move', clipId: visible.id, timelineStartFrame: movedOffset * projectRate });
	const moved = controller.project;
	assert.ok(validateSoundscaperProject(moved));
	assert.equal(moved.clips[0]?.timelineStartFrame, 2_000);
	const host = moved.tracks[0];
	assert.ok(host?.type === 'audio');
	assert.deepEqual(host.clipIds, [visible.id]);
	const expected: unknown = await engine.renderMix({ startFrame: 1_990, endFrame: 2_020 });
	assert.ok(expected instanceof AudioBuffer);
	assert.ok(expected.getChannelData(0).some(sample => sample !== 0));
	let bytes: ArrayBuffer | undefined;
	const save = generation === 'aup3' ? controller.actions.project.saveAup3 : controller.actions.project.saveAup4;
	const saved = await save({ useFileSystemAccess: false, saveFile: async request => {
		bytes = await request.blob.arrayBuffer();
		return { fileName: request.suggestedName, size: request.blob.size };
	} });
	assert.ok(saved && !('cancelled' in saved) && bytes instanceof ArrayBuffer);
	const exported = new SQL.Database(new Uint8Array(bytes));
	try {
		const { document } = certify(exported);
		assert.ok(document);
		const [track] = audacityXmlChildren(document.root, 'wavetrack');
		assert.equal(audacityXmlAttribute(track, 'rate'), trackRate);
		const clips = audacityXmlChildren(track, 'waveclip');
		const expectedNames = includeArchived ? [normal.name, archived.name] : [normal.name];
		assert.deepEqual(clips.map((node: unknown) => audacityXmlAttribute(node, 'name')), expectedNames);
		const native = clips.map((node: unknown) => {
			const offset = Number(audacityXmlAttribute(node, 'offset'));
			const [sequence] = audacityXmlChildren(node, 'sequence');
			const [reference] = audacityXmlChildren(sequence, 'waveblock');
			const block = readAup4SampleBlock(exported, Number(audacityXmlAttribute(reference, 'blockid')));
			assert.ok(block);
			return { offset, samples: decodeAudacitySampleBlock(block.samples, block.sampleformat) };
		});
		assert.deepEqual(native, [
			{ offset: movedOffset, samples: Float32Array.from(normal.samples) },
			...(includeArchived ? [{ offset: archived.offset, samples: Float32Array.from(archived.samples) }] : []),
		]);
	} finally { exported.close(); }
	const report: unknown = saved.compatibilityReport;
	assert.ok(report && typeof report === 'object' && 'items' in report && Array.isArray(report.items));
	const items: readonly unknown[] = report.items;
	assert.equal(items.some(item => item && typeof item === 'object' && 'code' in item && item.code === 'PROJECT_BIN_OMITTED'), !includeArchived);
	const current = controller.project;
	assert.ok(validateSoundscaperProject(current));
	assert.deepEqual(current.projectBin.clips, moved.projectBin.clips);
	const [bin] = current.projectBin.clips;
	assert.ok(bin?.kind === 'audio');
	const binSource = current.sources.find(source => source.id === bin.sourceId);
	assert.ok(binSource?.kind === 'audio');
	assert.deepEqual(await readCustodyPcm(store, binSource), [Float32Array.from(archived.samples)]);
	if (!includeArchived) {
		assert.ok(!retainedAup4BinClips(current).has(bin.id));
		await controller.actions.edit.undo();
		const reverted = controller.project;
		assert.ok(validateSoundscaperProject(reverted));
		assert.ok(retainedAup4BinClips(reverted).has(bin.id));
	}

	await controller.actions.project.openAup4(new File([bytes], `Moved.${generation}`));
	const reopened = controller.project;
	assert.ok(validateSoundscaperProject(reopened));
	assert.deepEqual(reopened.clips.map(clip => clip.title), [normal.name]);
	assert.deepEqual(reopened.projectBin.clips.map(clip => clip.title), includeArchived ? [archived.name] : []);
	const actual: unknown = await engine.renderMix({ startFrame: 1_990, endFrame: 2_020 });
	assert.ok(actual instanceof AudioBuffer);
	assert.deepEqual(actual.getChannelData(0), expected.getChannelData(0));
});
