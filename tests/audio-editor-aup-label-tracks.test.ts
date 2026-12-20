/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAup3Fixture, createAup3ProjectData, serializeAup3Xml } from './aup3-fixture.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { audacityXmlAttribute, audacityXmlChildren, encodeAudacityBinaryXml } from '../src/common/editor/audacity-binary-xml.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import {
	initializeAup4Database, insertAup4SampleBlock, prepareAudacitySerializedDatabase, prepareAup4PortableExport,
	readAup4SampleBlock, upgradeAudacityProjectDatabase, writeAup4Document,
} from '../src/common/editor/aup4-database.js';
import { AUP4_AUDACITY_VERSION, AUP4_BINARY_XML_VERSION } from '../src/common/editor/aup4-profile-values.js';
import { createAup4SampleBlock } from '../src/common/editor/aup4-sample-block.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import type { NativeAup4Client } from '../src/common/editor/controller/document/native-project-types.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';

type Generation = 'aup3' | 'aup4';
const samples = [0.125, -0.5, 0.75];
const nativeTracks = [
	{ name: 'Speaker cue sheet', labels: [['In', 0.125, 0.2500078125], ['Out', 0.5, 0.5]] },
	{ name: 'Music cue sheet', labels: [['Fade', 0.125, 0.5], ['Hit', 0.25, 0.25]] },
] as const;

function batchTitles(batches: ReadonlyMap<string, ReadonlySet<string>>) {
	return [...batches.values()].map(batch => [...batch].sort().join(',')).sort();
}

async function sourceFile(generation: Generation) {
	const options = { sampleRate: 48_000, tracks: [{ name: 'Outline', clips: [{ samples }] }, { name: 'Reference', clips: [{ samples: [-0.5] }] }] };
	const bytes = await createAup3Fixture({ SQL, ...options });
	const { project, sampleBlocks } = createAup3ProjectData(options);
	const labelTracks = nativeTracks.map(({ name, labels }) => ({
		name: 'labeltrack', attributes: { name, numlabels: labels.length },
		children: labels.map(([title, t, t1]) => ({ name: 'label', attributes: { title, t, t1 } })),
	}));
	const [first, second] = project.children.filter(node => node.name === 'wavetrack');
	assert.ok(first && second);
	const emptyLabelTrack = { name: 'labeltrack', attributes: { name: 'Empty cues', numlabels: 0 }, children: [] };
	const xml = serializeAup3Xml({ ...project, children: [labelTracks[0], first, emptyLabelTrack, labelTracks[1], second] });
	const database = new SQL.Database(prepareAudacitySerializedDatabase(bytes));
	try {
		database.run('UPDATE project SET dict = ?, doc = ? WHERE id = 1', [xml.dictionary, xml.document]);
		if (generation === 'aup3') return new File([Uint8Array.from(database.export())], 'Two imported label tracks.aup3');
		const { document: { root } } = upgradeAudacityProjectDatabase(database).validation;
		for (const [name, value] of [['version', AUP4_BINARY_XML_VERSION], ['audacityversion', AUP4_AUDACITY_VERSION]] as const) {
			const index = root.content.findIndex((entry: { kind: string; name?: string }) => entry.kind === 'attribute' && entry.name === name);
			assert.ok(index >= 0);
			root.content[index] = { kind: 'attribute', name, type: 'string', value };
		}
		const modern = new SQL.Database();
		try {
			initializeAup4Database(modern);
			for (const block of sampleBlocks) assert.equal(insertAup4SampleBlock(modern, createAup4SampleBlock(Float32Array.from(block.samples))), block.id);
			writeAup4Document(modern, encodeAudacityBinaryXml(root), { autosave: false });
			assert.ok(prepareAup4PortableExport(modern).document);
			return new File([Uint8Array.from(modern.export())], 'Two imported label tracks.aup4');
		} finally { modern.close(); }
	} finally { database.close(); }
}

for (const { source, generation, mode } of [
	{ source: 'aup4', generation: 'aup3', mode: 'direct' },
	{ source: 'aup3', generation: 'aup4', mode: 'direct' },
	{ source: 'aup4', generation: 'aup4', mode: 'archive copy' },
	{ source: 'aup3', generation: 'aup4', mode: 'moved' },
	{ source: 'aup3', generation: 'aup4', mode: 'copied' },
	{ source: 'aup3', generation: 'aup4', mode: 'reassigned' },
] as const) test(`Open ${source} and portable ${generation} Save handle native label track custody after ${mode}`, async context => {
	const initial = await sourceFile(source);
	const saved = new SQL.Database();
	const initialize = generation === 'aup3' ? initializeAup3Database : initializeAup4Database;
	const verify = generation === 'aup3' ? prepareAup3PortableExport : prepareAup4PortableExport;
	initialize(saved);
	const entry = { projectId: 'native', database: saved, pool: null, targetGeneration: generation };
	const operation = { id: 'save', checkCancelled() {}, progress() {} };
	const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
	let opening: InstanceType<typeof SQL.Database> | null = null;
	let archive: File | undefined;
	context.after(() => { opening?.close(); saved.close(); });
	const client: NativeAup4Client = { ...createFixture().runtime.createAup4Client({}),
		async openFile(_id, file) {
			assert.ok(file instanceof File);
			opening = new SQL.Database(prepareAudacitySerializedDatabase(new Uint8Array(await file.arrayBuffer())));
			return { readOnly: false, sourceGeneration: source };
		},
		async decode() {
			const database = opening;
			assert.ok(database);
			const { document } = upgradeAudacityProjectDatabase(database).validation;
			const decoded = await decodeAudacityProjectTree(document.root,
				(id: number) => readAup4SampleBlock(database, id), { sourceGeneration: source });
			return { ...decoded, sources: decoded.sources.map(({ sourceId, sampleRate, channels }) => {
				assert.ok(channels);
				return { sourceId, sampleRate, channels };
			}) };
		},
		async close() { opening?.close(); opening = null; },
		async writeSnapshot(_id, project, sources) {
			const { snapshotId } = writer.begin({ projectId: entry.projectId, project, autosave: false }, operation);
			for await (const source of sources) writer.appendSource({ projectId: entry.projectId, snapshotId, source }, operation);
			return writer.finalize({ projectId: entry.projectId, snapshotId }, operation);
		},
		async export() { return { bytes: saved.export(), validation: { ...verify(saved) } }; },
	};
	const fileService = {
		...createAudioEditorFileService(),
		prepareSave: async () => ({ mode: 'blob' as const, target: { browserDownload: true }, fileName: 'Saved label tracks.sscape' }),
		saveFile: async (request: unknown) => {
			assert.ok(request && typeof request === 'object' && 'blob' in request && request.blob instanceof Blob
				&& 'suggestedName' in request && typeof request.suggestedName === 'string');
			archive = new File([request.blob], request.suggestedName);
			return { method: 'blob' as const, fileName: request.suggestedName, size: request.blob.size };
		},
	};
	const { controller } = await controllerSession(context, {
		aup4Client: client, adaptAudacityProject: importSoundscaperAudacityProject,
		fileService, scapeProjectRuntime: createSoundscaperScapeNativeRuntime(),
	});
	await controller.actions.project.openAup4(initial);
	const project = controller.project;
	assert.ok(validateSoundscaperProject(project));
	const expectedBatches = new Map<string, Set<string>>();
	for (const { id, name, batchId } of project.timelineAnnotations) {
		assert.ok(id && batchId);
		const batch = expectedBatches.get(batchId) ?? new Set<string>();
		batch.add(name);
		expectedBatches.set(batchId, batch);
	}
	assert.deepEqual(new Set(expectedBatches.values()), new Set(nativeTracks.map(track => new Set(track.labels.map(([title]) => title)))));
	const speaker = project.timelineAnnotations.filter(annotation => annotation.name === 'In' || annotation.name === 'Out');
	if (mode === 'archive copy') {
		const scape = await controller.actions.project.saveScape({ fileName: 'Saved label tracks', useFileSystemAccess: false });
		assert.ok('manifest' in scape && archive);
		await controller.actions.project.rename('Local edit after archive');
		const decisions: string[] = [];
		await controller.actions.project.openScapeFile(archive, request => { decisions.push(request.kind); return 'copy'; });
		const opened = controller.project;
		assert.ok(validateSoundscaperProject(opened));
		assert.notEqual(opened.id, project.id);
		assert.deepEqual(decisions, ['collision']);
		assert.deepEqual(opened.timelineAnnotations, project.timelineAnnotations);
		assert.deepEqual(opened.tracks.map(track => track.id), project.tracks.map(track => track.id));
	}
	if (mode === 'moved') {
		const moved = speaker.find(annotation => annotation.name === 'In');
		assert.ok(moved);
		await controller.actions.timelineAnnotations.move([moved.id], 24_000);
	}
	if (mode === 'reassigned') {
		const replacement = project.timelineAnnotations.find(annotation => annotation.name === 'Hit');
		assert.ok(replacement?.batchId);
		const timelineAnnotations = project.timelineAnnotations.map(annotation => annotation.name === 'Out'
			? { ...annotation, batchId: replacement.batchId } : annotation);
		await controller.actions.project.open({ ...project, id: `${project.id}-reassigned`, timelineAnnotations });
		const edited = controller.project;
		assert.ok(validateSoundscaperProject(edited));
		assert.deepEqual(edited.timelineAnnotations, timelineAnnotations);
	}
	if (mode === 'copied') {
		const audioTrack = project.tracks.find(track => track.type === 'audio');
		assert.ok(audioTrack);
		await controller.actions.edit.commit({
			type: 'selection/set', startFrame: 100, endFrame: 200, trackIds: [audioTrack.id],
			clipIds: [], annotationIds: speaker.map(({ id }) => id), frequencyRange: null,
		});
		await controller.actions.edit.copy();
		await controller.actions.edit.paste();
		const edited = controller.project;
		assert.ok(validateSoundscaperProject(edited));
		assert.equal(edited.timelineAnnotations.length, 6);
		const newBatch = edited.timelineAnnotations.filter(annotation => !project.timelineAnnotations.some(({ id }) => annotation.id === id));
		assert.equal(newBatch[0]?.batchId, newBatch[1]?.batchId);
		assert.notEqual(newBatch[0]?.batchId, speaker[0]?.batchId);
		assert.ok(newBatch.every(annotation => annotation.opaqueExtensions.audacityLabelTrackBinding));
	}
	const save = generation === 'aup3' ? controller.actions.project.saveAup3 : controller.actions.project.saveAup4;
	let bytes: ArrayBuffer | undefined;
	const result = await save({ useFileSystemAccess: false, saveFile: async request => {
		bytes = await request.blob.arrayBuffer();
		return { fileName: request.suggestedName, size: request.blob.size };
	} });
	assert.ok(result && !('cancelled' in result) && bytes instanceof ArrayBuffer);
	const report: unknown = result.compatibilityReport;
	assert.ok(report && typeof report === 'object' && 'items' in report && Array.isArray(report.items));
	const items: readonly unknown[] = report.items;
	const codes = items.flatMap(item => item && typeof item === 'object' && 'code' in item && typeof item.code === 'string' ? [item.code] : []);
	const reopened = new SQL.Database(new Uint8Array(bytes));
	try {
		const { document } = verify(reopened);
		assert.ok(document);
		const tracks = audacityXmlChildren(document.root, 'labeltrack').map((track: unknown) => ({
			name: audacityXmlAttribute(track, 'name'),
			labels: audacityXmlChildren(track, 'label').map((label: unknown) => ['title', 't', 't1'].map(key => audacityXmlAttribute(label, key))),
		}));
		const decoded = await decodeAudacityProjectTree(document.root, (id: number) => readAup4SampleBlock(reopened, id), { sourceGeneration: generation });
		assert.deepEqual(decoded.sources.map(source => source.channels), [[Float32Array.from(samples)], [Float32Array.of(-0.5)]]);
		const empty = { name: 'Empty cues', labels: [] };
		const speakerTrack = mode === 'moved'
			? { name: nativeTracks[0].name, labels: [['Out', .5, .5], ['In', .625, .75]] }
			: nativeTracks[0];
		const expectedTracks = mode === 'reassigned'
			? [empty, { name: 'Timeline annotations', labels: [['In', .125, .25], ['Fade', .125, .5], ['Hit', .25, .25], ['Out', .5, .5]] }]
			: [speakerTrack, empty, nativeTracks[1]];
		assert.deepEqual(tracks.slice(0, expectedTracks.length), expectedTracks, codes.filter(code => code.includes('ANNOTATION')).join(', '));
		const order = audacityXmlChildren(document.root).filter((node: { name: string }) => node.name === 'wavetrack' || node.name === 'labeltrack')
			.map((track: unknown) => audacityXmlAttribute(track, 'name'));
		assert.deepEqual(order, mode === 'reassigned'
			? ['Outline', 'Empty cues', 'Reference', 'Timeline annotations']
			: ['Speaker cue sheet', 'Outline', 'Empty cues', 'Music cue sheet', 'Reference', ...(mode === 'copied' ? ['Timeline annotations'] : [])]);
		if (mode === 'copied') assert.equal(tracks[3]?.labels.length, 2);
		const reopenedProject = importSoundscaperAudacityProject(decoded.project);
		const reopenedBatches = new Map<string, Set<string>>();
		for (const { name, batchId } of reopenedProject.timelineAnnotations) {
			assert.ok(batchId);
			const batch = reopenedBatches.get(batchId) ?? new Set<string>();
			batch.add(name);
			reopenedBatches.set(batchId, batch);
		}
		assert.deepEqual(batchTitles(reopenedBatches), mode === 'reassigned' ? ['Fade,Hit,In,Out']
			: mode === 'copied' ? [...batchTitles(expectedBatches), 'In,Out'].sort() : batchTitles(expectedBatches));
		assert.equal(codes.includes('TIMELINE_ANNOTATION_BATCH_ID_OMITTED'), mode === 'reassigned' || mode === 'copied');
	} finally { reopened.close(); }
});
