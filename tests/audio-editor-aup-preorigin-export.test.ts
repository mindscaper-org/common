/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import type { Aup3XmlNode } from '../src/common/editor/aup3-profile.ts';
import { audacityXmlAttribute, audacityXmlChildren as readChildren, createAudacityXmlNode, encodeAudacityBinaryXml } from '../src/common/editor/audacity-binary-xml.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import {
	initializeAup4Database, insertAup4SampleBlock, prepareAudacitySerializedDatabase, prepareAup4PortableExport,
	readAup4SampleBlock, upgradeAudacityProjectDatabase, writeAup4Document,
} from '../src/common/editor/aup4-database.js';
import { AUP4_AUDACITY_VERSION, AUP4_BINARY_XML_VERSION } from '../src/common/editor/aup4-profile-values.js';
import { createAup4SampleBlock } from '../src/common/editor/aup4-sample-block.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import type { NativeAup4Client } from '../src/common/editor/controller/document/native-project-types.ts';
import type { Aup4CompatibilityReport } from '../src/common/editor/controller/shared/app-helpers.ts';
import { parseScapeProjectDocument, serializeScapeProjectDocument } from '../src/common/editor/scape-project-document.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { applySoundscaperProjectCommand } from '../src/soundscaper/editor-project-commands.ts';
import { validateSoundscaperProject, type SoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createAup3Fixture } from './aup3-fixture.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

type Generation = 'aup3' | 'aup4';
const audacityXmlChildren: (node: Aup3XmlNode | undefined, name?: string) => Aup3XmlNode[] = readChildren;
const sampleRate = 48_000;
const early = { name: 'Early cue', blockId: 1, offset: -2, samples: [-0.75, 0.0625] };
const hidden = { name: 'Hidden cut', blockId: 2, offset: -1.0000078125,
	trimLeft: 1.25 / sampleRate, trimRight: 0.75 / sampleRate, samples: [0.25, -0.5, 0.75, -0.125] };
const live = { name: 'Main cut', blockId: 3, offset: .125, samples: [0.375, -0.25, 0.125] };

async function openNative(generation: Generation, {
	visibleRate = sampleRate, hiddenGain = 257, interleaveOpaqueChild = false,
	projectRate = sampleRate, hiddenRate = sampleRate, hiddenCuts = [early, hidden],
} = {}) {
	const bytes = await createAup3Fixture({ SQL, sampleRate: projectRate, tracks: [
		{ name: 'Main', rate: visibleRate, gain: 0.75, clips: [live] },
		{ name: 'Hidden host', rate: hiddenRate, gain: hiddenGain, pan: -0.5, mute: true, clips: hiddenCuts },
	] });
	const legacy = new SQL.Database(prepareAudacitySerializedDatabase(bytes));
	const modern = new SQL.Database();
	try {
		const legacyValidation = upgradeAudacityProjectDatabase(legacy).validation;
		const validation = generation === 'aup3' ? legacyValidation : (() => {
			const root: Aup3XmlNode = legacyValidation.document.root;
			for (const [name, value] of [['version', AUP4_BINARY_XML_VERSION], ['audacityversion', AUP4_AUDACITY_VERSION]] as const) {
				const index = root.content.findIndex(entry => entry.kind === 'attribute' && entry.name === name);
				assert.ok(index >= 0);
				root.content[index] = { kind: 'attribute', name, type: 'string', value };
			}
			if (interleaveOpaqueChild) {
				const host = trackNamed(root, 'Hidden host');
				const slot = host.content.findIndex(entry => entry.kind === 'node' && entry.node.name === 'waveclip');
				assert.ok(slot >= 0);
				host.content.splice(slot + 1, 0, { kind: 'node', node: createAudacityXmlNode('extension', []) });
			}
			initializeAup4Database(modern);
			for (const clip of [...hiddenCuts, live]) {
				assert.equal(insertAup4SampleBlock(modern, createAup4SampleBlock(Float32Array.from(clip.samples))), clip.blockId);
			}
			writeAup4Document(modern, encodeAudacityBinaryXml(root), { autosave: false });
			return prepareAup4PortableExport(modern);
		})();
		const database = generation === 'aup3' ? legacy : modern;
		const decoded = await decodeAudacityProjectTree(validation.document.root, (id: number) => readAup4SampleBlock(database, id),
			{ sourceGeneration: generation });
		const audio = new Map<string, readonly Float32Array[]>();
		for (const source of decoded.sources) {
			assert.ok(source.channels);
			audio.set(source.sourceId, source.channels);
		}
		return { project: importSoundscaperAudacityProject(decoded.project), audio };
	} finally {
		legacy.close();
		modern.close();
	}
}

function binCut(project: SoundscaperProject, name: string) {
	const clip = project.projectBin.clips.find(item => item.title === name);
	assert.ok(clip?.kind === 'audio');
	return clip;
}

async function exportNative(context: TestContext, generation: Generation, project: SoundscaperProject,
	audio: ReadonlyMap<string, readonly Float32Array[]>) {
	const database = new SQL.Database();
	try {
		if (generation === 'aup3') initializeAup3Database(database);
		else initializeAup4Database(database);
		const entry = { projectId: 'native', database, pool: null, targetGeneration: generation };
		const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const operation = { id: 'save', checkCancelled() {}, progress() {} };
		let report: Aup4CompatibilityReport | undefined;
		const client: NativeAup4Client = { ...createFixture().runtime.createAup4Client({}),
			async writeSnapshot(_id, current, sources) {
				const { snapshotId } = writer.begin({ projectId: entry.projectId, project: current, autosave: false }, operation);
				for await (const source of sources) writer.appendSource({ projectId: entry.projectId, snapshotId, source }, operation);
				const result = writer.finalize({ projectId: entry.projectId, snapshotId }, operation);
				report = result.compatibilityReport;
				return result;
			},
			async export() {
				const validation = generation === 'aup3' ? prepareAup3PortableExport(database) : prepareAup4PortableExport(database);
				return { bytes: database.export(), validation: { ...validation } };
			},
		};
		const { controller, store } = await controllerSession(context, { aup4Client: client });
		for (const source of project.sources) {
			assert.ok(source.kind === 'audio');
			const channels = audio.get(source.id);
			if (!channels) continue;
			const destination = await store.beginSourceWrite(source.storageKey, source);
			await destination.write(channels.map(channel => channel.slice()));
			await destination.commit();
		}
		await controller.actions.project.open(project);
		const save = generation === 'aup3' ? controller.actions.project.saveAup3 : controller.actions.project.saveAup4;
		let bytes: ArrayBuffer | undefined;
		const saved = await save({ useFileSystemAccess: false, saveFile: async request => {
			assert.ok(request.blob instanceof Blob);
			bytes = await request.blob.arrayBuffer();
			return { fileName: request.suggestedName, size: request.blob.size };
		} });
		assert.ok(saved && !('cancelled' in saved) && bytes && report);
		const portable = new SQL.Database(new Uint8Array(bytes));
		try {
			const validation = generation === 'aup3' ? prepareAup3PortableExport(portable) : prepareAup4PortableExport(portable);
			assert.ok(validation.document);
			const root = validation.document.root;
			const { project: reopened, sources } = await decodeAudacityProjectTree(root,
				(id: number) => readAup4SampleBlock(portable, id), { sourceGeneration: generation });
			const pcmBySource = new Map(sources.map(source => [source.sourceId, source.channels]));
			const pcmByTitle = new Map([...reopened.clips, ...reopened.projectBin.clips].map(clip => [
				clip.title, pcmBySource.get(clip.sourceId),
			]));
			return { root, pcmByTitle, reopened, report };
		} finally {
			portable.close();
		}
	} finally {
		database.close();
	}
}

function trackNamed(root: Aup3XmlNode, name: string) {
	const track = audacityXmlChildren(root, 'wavetrack').find(node => audacityXmlAttribute(node, 'name') === name);
	assert.ok(track);
	return track;
}

function clipNames(track: Aup3XmlNode): readonly unknown[] {
	return audacityXmlChildren(track, 'waveclip').map(node => audacityXmlAttribute(node, 'name'));
}

function omittedBinClips(report: Aup4CompatibilityReport): unknown {
	const data = report.items.find(item => item.code === 'PROJECT_BIN_OMITTED')?.data;
	return data && typeof data === 'object' && 'clipCount' in data ? data.clipCount : undefined;
}

for (const generation of ['aup3', 'aup4'] as const) test(`File Export ${generation} retains newly imported pre-origin cuts after Scape save and reopen`, async context => {
	const { project, audio } = await openNative(generation);
	const original = binCut(project, hidden.name);
	assert.deepEqual([original.timelineStartFrame, original.sourceStartFrame, original.durationFrames, original.trimEndFrames], [0, 1, 2, 1]);
	assert.deepEqual(audio.get(original.sourceId), [Float32Array.from(hidden.samples)]);
	const liveCut = project.clips[0];
	assert.ok(liveCut?.kind === 'audio');
	const withOrdinaryBinItem = applySoundscaperProjectCommand(project, { type: 'project-bin/add', clip: {
		id: 'ordinary-bin-item', sourceId: liveCut.sourceId, title: 'Ordinary Bin item',
	} });
	const scape = parseScapeProjectDocument(serializeScapeProjectDocument(withOrdinaryBinItem));
	assert.ok(validateSoundscaperProject(scape));
	const { root, pcmByTitle, reopened, report } = await exportNative(context, generation, scape, audio);
	const host = trackNamed(root, 'Hidden host');
	assert.deepEqual(clipNames(host), [early.name, hidden.name]);
	assert.deepEqual(clipNames(trackNamed(root, 'Main')), [live.name]);
	assert.deepEqual(['gain', 'pan', 'mute'].map(name => audacityXmlAttribute(host, name)), [257, -0.5, true]);
	const cut = audacityXmlChildren(host, 'waveclip')[1]!;
	assert.deepEqual(['offset', 'trimLeft', 'trimRight'].map(name => audacityXmlAttribute(cut, name)),
		[hidden.offset, hidden.trimLeft, hidden.trimRight]);
	for (const clip of [early, hidden, live]) assert.deepEqual(pcmByTitle.get(clip.name), [Float32Array.from(clip.samples)]);
	assert.deepEqual(reopened.projectBin.clips.map(clip => clip.title), [early.name, hidden.name]);
	assert.deepEqual(reopened.clips.map(clip => clip.title), [live.name]);
	assert.equal(omittedBinClips(report), 1);
});

for (const scenario of ['remove', 'remove owner', 're-bin copy'] as const) test(`AUP4 export honors ${scenario} for an imported pre-origin cut`, async context => {
	const { project, audio } = await openNative('aup4');
	const original = binCut(project, hidden.name);
	const withoutEarly = applySoundscaperProjectCommand(project,
		{ type: 'project-bin/remove-from-project', clipId: binCut(project, early.name).id });
	let edited: SoundscaperProject;
	let omittedBinCount: number | undefined;
	if (scenario === 'remove') {
		edited = applySoundscaperProjectCommand(withoutEarly, { type: 'project-bin/remove-from-project', clipId: original.id });
		assert.ok(!edited.sources.some(source => source.id === original.sourceId));
	} else if (scenario === 'remove owner') {
		edited = applySoundscaperProjectCommand(withoutEarly, { type: 'track/remove', trackId: project.tracks[1]!.id });
		assert.ok(edited.projectBin.clips.some(clip => clip.id === original.id));
		omittedBinCount = 1;
	} else {
		const placed = applySoundscaperProjectCommand(withoutEarly, { type: 'project-bin/place', binClipId: original.id,
			trackId: project.tracks[0]!.id, clipId: 'placed', timelineStartFrame: 100 });
		const deletedOriginal = applySoundscaperProjectCommand(placed, { type: 'project-bin/remove', clipId: original.id });
		edited = applySoundscaperProjectCommand(deletedOriginal, { type: 'project-bin/move-from-timeline', clipIds: ['placed'] });
		const copy = binCut(edited, hidden.name);
		assert.deepEqual([copy.id, copy.sourceId, copy.timelineStartFrame], ['placed', original.sourceId, 100]);
		assert.deepEqual(copy.opaqueExtensions.aup4WaveClip, original.opaqueExtensions.aup4WaveClip);
		omittedBinCount = 1;
	}
	const { root, pcmByTitle, report } = await exportNative(context, 'aup4', edited, audio);
	assert.deepEqual(clipNames(trackNamed(root, 'Main')), [live.name]);
	assert.deepEqual(pcmByTitle.get(live.name), [Float32Array.from(live.samples)]);
	assert.equal(pcmByTitle.size, 1);
	if (scenario !== 'remove owner') assert.deepEqual(clipNames(trackNamed(root, 'Hidden host')), []);
	assert.equal(omittedBinClips(report), omittedBinCount);
});

test('AUP4 export still omits pre-origin clips from an editing copy with only legacy opaque XML', async context => {
	const { project, audio } = await openNative('aup4');
	const legacy = { ...project, projectBin: { clips: project.projectBin.clips.map(clip => {
		const opaqueExtensions = { ...clip.opaqueExtensions };
		delete opaqueExtensions.aup4PreOrigin;
		return { ...clip, opaqueExtensions };
	}) } };
	assert.ok(validateSoundscaperProject(legacy));
	const { root, pcmByTitle, report } = await exportNative(context, 'aup4', legacy, audio);
	assert.deepEqual(clipNames(trackNamed(root, 'Hidden host')), []);
	assert.deepEqual(clipNames(trackNamed(root, 'Main')), [live.name]);
	assert.equal(pcmByTitle.size, 1);
	assert.equal(omittedBinClips(report), 2);
});

test('AUP4 export leaves a pre-origin Bin cut omitted after its source bytes are replaced', async context => {
	const { project, audio } = await openNative('aup4');
	const original = binCut(project, hidden.name);
	const withoutEarly = applySoundscaperProjectCommand(project,
		{ type: 'project-bin/remove-from-project', clipId: binCut(project, early.name).id });
	const rewritten = applySoundscaperProjectCommand(withoutEarly, { type: 'source/rewrite-media', sourceId: original.sourceId,
		changes: { storageKey: 'rewritten', frameCount: hidden.samples.length, contentSha256: 'bc'.repeat(32) },
		clips: [{ clipId: original.id, sourceStartFrame: original.sourceStartFrame }] });
	assert.equal(binCut(rewritten, hidden.name).sourceId, original.sourceId);
	assert.equal(rewritten.sources.find(source => source.id === original.sourceId)?.storageKey, 'rewritten');
	audio.set(original.sourceId, [Float32Array.from(hidden.samples, sample => -sample)]);
	const { root, pcmByTitle, report } = await exportNative(context, 'aup4', rewritten, audio);
	assert.deepEqual(clipNames(trackNamed(root, 'Hidden host')), []);
	assert.deepEqual(clipNames(trackNamed(root, 'Main')), [live.name]);
	assert.equal(pcmByTitle.size, 1);
	assert.equal(omittedBinClips(report), 1);
});


test('AUP4 keeps the visible source clock when the imported Bin cut returns on the same track', async context => {
	const { project, audio } = await openNative('aup4', { visibleRate: 44_100 });
	const liveCut = project.clips[0]!;
	const moved = applySoundscaperProjectCommand(project, { type: 'clip/move', clipId: liveCut.id,
		trackId: project.tracks[1]!.id, timelineStartFrame: 6000 });
	const { root, pcmByTitle, reopened, report } = await exportNative(context, 'aup4', moved, audio);
	const host = trackNamed(root, 'Hidden host');
	assert.equal(audacityXmlAttribute(host, 'rate'), 44_100);
	assert.deepEqual(clipNames(host), [early.name, hidden.name, live.name]);
	assert.deepEqual(pcmByTitle.get(live.name), [Float32Array.from(live.samples)]);
	const cut = audacityXmlChildren(host, 'waveclip').find(clip => audacityXmlAttribute(clip, 'name') === hidden.name)!;
	assert.equal(audacityXmlAttribute(cut, 'offset'), hidden.offset);
	assert.equal(audacityXmlAttribute(cut, 'trimLeft'), hidden.trimLeft);
	assert.equal(audacityXmlAttribute(cut, 'trimRight'), hidden.trimRight);
	const hiddenEdit = binCut(importSoundscaperAudacityProject(reopened), hidden.name);
	assert.equal(hiddenEdit.durationFrames, binCut(project, hidden.name).durationFrames);
	assert.equal(omittedBinClips(report), undefined);
});

test('AUP4 keeps a hidden cut in its native slot and applies its imported fader once', async context => {
	const { project, audio } = await openNative('aup4', { hiddenGain: 8, interleaveOpaqueChild: true });
	const original = binCut(project, hidden.name);
	assert.equal(original.gain, 2);
	const edited = applySoundscaperProjectCommand(project,
		{ type: 'project-bin/remove-from-project', clipId: binCut(project, early.name).id });
	const { root, pcmByTitle } = await exportNative(context, 'aup4', edited, audio);
	const host = trackNamed(root, 'Hidden host');
	assert.equal(audacityXmlAttribute(host, 'gain'), 8);
	assert.deepEqual(audacityXmlChildren(host).filter(node => node.name !== 'effects').map(node => node.name), ['extension', 'waveclip']);
	const clip = audacityXmlChildren(host, 'waveclip')[0]!;
	assert.equal(audacityXmlAttribute(clip, 'name'), hidden.name);
	assert.equal(audacityXmlChildren(audacityXmlChildren(clip, 'envelope')[0], 'controlpoint').length, 0);
	assert.deepEqual(pcmByTitle.get(hidden.name), [Float32Array.from(hidden.samples)]);
});

test('AUP4 can export the remaining project when an imported Bin source is unavailable', async context => {
	const { project, audio } = await openNative('aup4');
	audio.delete(binCut(project, hidden.name).sourceId);
	const { root, pcmByTitle, report } = await exportNative(context, 'aup4', project, audio);
	assert.deepEqual(clipNames(trackNamed(root, 'Hidden host')), [early.name]);
	assert.deepEqual(pcmByTitle.get(live.name), [Float32Array.from(live.samples)]);
	assert.equal(omittedBinClips(report), 1);
});


const shortCuts = [
	{ description: 'shorter than one project sample', clock: 96_000,
		cut: { ...hidden, trimLeft: 0, trimRight: 0, samples: [.25] } },
	{ description: 'whose sub-sample trims round past the source window', clock: 48_000,
		cut: { ...hidden, trimLeft: .6 / 48_000, trimRight: .6 / 48_000, samples: [.25, -.5] } },
];
for (const { description, clock, cut } of shortCuts) test(`AUP4 retains a pre-origin cut ${description}`, async context => {
	const { project, audio } = await openNative('aup4', { projectRate: 44_100, hiddenRate: clock, hiddenCuts: [early, cut] });
	const imported = binCut(project, cut.name);
	assert.equal(imported.sourceDurationFrames, 1);
	assert.equal(imported.durationFrames, 1);
	const { root, pcmByTitle, reopened, report } = await exportNative(context, 'aup4', project, audio);
	const [, nativeCut] = audacityXmlChildren(trackNamed(root, 'Hidden host'), 'waveclip');
	assert.ok(nativeCut);
	assert.deepEqual(['offset', 'trimLeft', 'trimRight'].map(attribute => audacityXmlAttribute(nativeCut, attribute)),
		[cut.offset, cut.trimLeft, cut.trimRight]);
	assert.deepEqual(pcmByTitle.get(cut.name), [Float32Array.from(cut.samples)]);
	assert.equal(reopened.projectBin.clips.find(clip => clip.title === cut.name)?.durationFrames, 1);
	assert.equal(omittedBinClips(report), undefined);
});
