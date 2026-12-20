/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Aup3XmlNode } from '../src/common/editor/aup3-profile.ts';
import { audacityXmlAttribute, audacityXmlChildren } from '../src/common/editor/audacity-binary-xml.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import {
	initializeAup4Database, prepareAudacitySerializedDatabase, prepareAup4PortableExport, readAup4SampleBlock, upgradeAudacityProjectDatabase,
} from '../src/common/editor/aup4-database.js';
import { retainedAup4BinClips } from '../src/common/editor/aup4-pre-origin.ts';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import type { NativeAup4Client } from '../src/common/editor/controller/document/native-project-types.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { createAup3Fixture } from './aup3-fixture.js';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const hidden = { name: 'Hidden cut', offset: -1.0000078125,
	trimLeft: 1.25 / 48_000, trimRight: 0.75 / 48_000, samples: [0.25, -0.5, 0.75, -0.125] };
const live = { name: 'Main cut', offset: .125, samples: [0.375, -0.25, 0.125] };

async function fileSession(context: TestContext) {
	const portable = new SQL.Database();
	initializeAup4Database(portable);
	const entry = { projectId: 'native', database: portable, pool: null, targetGeneration: 'aup4' };
	const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
	const operation = { id: 'save', checkCancelled() {}, progress() {} };
	const archives: File[] = [];
	let opening: InstanceType<typeof SQL.Database> | null = null;
	const client: NativeAup4Client = { ...createFixture().runtime.createAup4Client({}),
		async openFile(_id, file) {
			assert.ok(file instanceof File);
			opening = new SQL.Database(prepareAudacitySerializedDatabase(new Uint8Array(await file.arrayBuffer())));
			return { readOnly: false, sourceGeneration: 'aup3' };
		},
		async decode() {
			const database = opening;
			assert.ok(database);
			const { document } = upgradeAudacityProjectDatabase(database).validation;
			const decoded = await decodeAudacityProjectTree(document.root,
				(id: number) => readAup4SampleBlock(database, id), { sourceGeneration: 'aup3' });
			const sources = decoded.sources.map(({ sourceId, sampleRate, channels }) => {
				assert.ok(channels);
				return { sourceId, sampleRate, channels };
			});
			return { ...decoded, sources };
		},
		async close() {
			opening?.close();
			opening = null;
		},
		async writeSnapshot(_id, project, sources) {
			const { snapshotId } = writer.begin({ projectId: entry.projectId, project, autosave: false }, operation);
			for await (const source of sources) writer.appendSource({ projectId: entry.projectId, snapshotId, source }, operation);
			return writer.finalize({ projectId: entry.projectId, snapshotId }, operation);
		},
		async export() {
			return { bytes: portable.export(), validation: { ...prepareAup4PortableExport(portable) } };
		},
	};
	const fileService = {
		...createAudioEditorFileService(),
		prepareSave: async () => ({ mode: 'blob' as const, target: { browserDownload: true }, fileName: 'Saved.sscape' }),
		saveFile: async (request: unknown) => {
			assert.ok(request && typeof request === 'object' && 'blob' in request && request.blob instanceof Blob
				&& 'suggestedName' in request && typeof request.suggestedName === 'string');
			archives.push(new File([request.blob], request.suggestedName));
			return { method: 'blob' as const, fileName: request.suggestedName, size: request.blob.size };
		},
	};
	context.after(() => { opening?.close(); portable.close(); });
	const options = { aup4Client: client, fileService, scapeProjectRuntime: createSoundscaperScapeNativeRuntime(),
		adaptAudacityProject: importSoundscaperAudacityProject };
	const { controller, store } = await controllerSession(context, options);
	return { controller, store, archives };
}

async function nativeExportHiddenCut(session: Awaited<ReturnType<typeof fileSession>>) {
	let bytes: ArrayBuffer | undefined;
	const result = await session.controller.actions.project.saveAup4({ useFileSystemAccess: false, saveFile: async request => {
		bytes = await request.blob.arrayBuffer();
		return { fileName: request.suggestedName, size: request.blob.size };
	} });
	assert.ok(result && !('cancelled' in result) && bytes);
	const database = new SQL.Database(new Uint8Array(bytes));
	try {
		const { document } = prepareAup4PortableExport(database);
		const hosts: Aup3XmlNode[] = audacityXmlChildren(document.root, 'wavetrack');
		const track = hosts.find(host => audacityXmlAttribute(host, 'name') === 'Hidden host');
		assert.ok(track);
		assert.equal(audacityXmlAttribute(track, 'gain'), 257);
		const decoded = await decodeAudacityProjectTree(document.root, (id: number) => readAup4SampleBlock(database, id), { sourceGeneration: 'aup4' });
		assert.deepEqual(decoded.project.clips.map(clip => clip.title), [live.name]);
		const [waveClip] = audacityXmlChildren(track, 'waveclip');
		const clip = decoded.project.projectBin.clips.find(item => item.title === hidden.name);
		if (!waveClip || !clip) return null;
		return {
			timing: ['offset', 'trimLeft', 'trimRight'].map(attribute => audacityXmlAttribute(waveClip, attribute)),
			pcm: decoded.sources.find(entry => entry.sourceId === clip.sourceId)?.channels,
		};
	} finally { database.close(); }
}

function document(value: unknown) {
	assert.ok(validateSoundscaperProject(value));
	return value;
}

function cutSource(project: ReturnType<typeof document>) {
	const cut = project.projectBin.clips.find(clip => clip.title === hidden.name);
	assert.ok(cut?.kind === 'audio');
	const source = project.sources.find(media => media.id === cut.sourceId);
	assert.ok(source?.kind === 'audio');
	return { cut, source };
}

for (const mode of ['fresh', 'copy', 'rewritten'] as const) test(`Audacity pre-origin binding through stock Scape File Save and Open (${mode})`, async context => {
	const sender = await fileSession(context);
	const bytes = await createAup3Fixture({ tracks: [
		{ name: 'Main', gain: 0.75, clips: [live] },
		{ name: 'Hidden host', gain: 257, pan: -0.5, mute: true, clips: [hidden] },
	] });
	await sender.controller.actions.project.openAup4(new File([Uint8Array.from(bytes)], 'Native original.aup3'));
	const before = document(sender.controller.project);
	const original = cutSource(before);
	assert.equal(retainedAup4BinClips(before).get(original.cut.id)?.placementKey, 'aup4PreOrigin');
	const editedPcm = Float32Array.from(hidden.samples, sample => -sample);
	if (mode === 'rewritten') {
		const storageKey = 'new-immutable-pcm';
		const writer = await sender.store.beginSourceWrite(storageKey, original.source);
		await writer.write([editedPcm]); await writer.commit();
		sender.controller.actions.edit.commit({ type: 'source/rewrite-media', sourceId: original.source.id,
			changes: { storageKey, frameCount: editedPcm.length, contentSha256: 'bc'.repeat(32) },
			clips: [{ clipId: original.cut.id, sourceStartFrame: original.cut.sourceStartFrame }] });
		const current = document(sender.controller.project);
		assert.equal(cutSource(current).source.storageKey, storageKey);
		assert.equal(retainedAup4BinClips(current).size, 0);
	}
	const saved = await sender.controller.actions.project.saveScape({ fileName: 'Saved', useFileSystemAccess: false });
	assert.ok('manifest' in saved);
	const [archive] = sender.archives; assert.ok(archive);
	const receiver = mode === 'copy' ? sender : await fileSession(context);
	if (mode === 'copy') await sender.controller.actions.project.rename('Locally edited project');
	const decisions: string[] = [];
	await receiver.controller.actions.project.openScapeFile(archive, request => { decisions.push(request.kind); return 'copy'; });
	const reopened = document(receiver.controller.project);
	const imported = cutSource(reopened);
	assert.equal(imported.cut.id, original.cut.id);
	assert.deepEqual(reopened.tracks.map(track => track.id), before.tracks.map(track => track.id));
	assert.deepEqual(decisions, mode === 'copy' ? ['collision'] : []);
	if (mode === 'copy') {
		assert.notEqual(reopened.id, before.id);
		assert.notEqual(imported.source.id, original.source.id);
		assert.notEqual(imported.source.storageKey, original.source.storageKey);
	} else assert.equal(imported.source.id, original.source.id);
	const expectedPcm = mode === 'rewritten' ? editedPcm : Float32Array.from(hidden.samples);
	assert.deepEqual(await readCustodyPcm(receiver.store, imported.source), [expectedPcm]);
	assert.deepEqual(await nativeExportHiddenCut(receiver), mode === 'rewritten' ? null : {
		timing: [hidden.offset, hidden.trimLeft, hidden.trimRight], pcm: [expectedPcm],
	});
});
