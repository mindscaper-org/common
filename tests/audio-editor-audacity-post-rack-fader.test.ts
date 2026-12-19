/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { initializeAup3Database, prepareAup3PortableExport, writeAup3Document } from '../src/common/editor/aup3-database.ts';
import { audacityXmlAttribute, audacityXmlAttributes, audacityXmlChildren, encodeAudacityBinaryXml } from '../src/common/editor/audacity-binary-xml.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock, writeAup4Document } from '../src/common/editor/aup4-database.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { createEffect } from '../src/common/editor/effects.js';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';

const sampleRate = 48_000;
const frames = 4_096;
type Generation = 'aup3' | 'aup4';
type NativeSnapshot = Parameters<ReturnType<typeof createAup4SnapshotWrites>['begin']>[0]['project'];
const waveTracks = (root: unknown): readonly unknown[] => audacityXmlChildren(root, 'wavetrack');
const gainAttributes = (root: unknown) => waveTracks(root).map(track => audacityXmlAttribute(track, 'gain'));

function write(generation: Generation, project: NativeSnapshot, pcm: ReadonlyMap<string, Float32Array[]>) {
	const database = new SQL.Database();
	try {
		if (generation === 'aup3') initializeAup3Database(database);
		else initializeAup4Database(database);
		const entry = { projectId: 'native', database, pool: null, targetGeneration: generation };
		const snapshots = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const context = { id: 'save', checkCancelled() {}, progress() {} };
		const { snapshotId } = snapshots.begin({ projectId: entry.projectId, project, autosave: false }, context);
		for (const [sourceId, channels] of pcm) snapshots.appendSource({ projectId: entry.projectId, snapshotId, source: { sourceId, channels } }, context);
		const { compatibilityReport } = snapshots.finalize({ projectId: entry.projectId, snapshotId }, context);
		return { bytes: database.export(), compatibilityReport };
	} finally { database.close(); }
}

const admit = (generation: Generation, database: InstanceType<typeof SQL.Database>) => generation === 'aup3'
	? prepareAup3PortableExport(database) : prepareAup4PortableExport(database);

function editNativeFaders(generation: Generation, bytes: Uint8Array, gain: number) {
	const database = new SQL.Database(bytes);
	try {
		const { document } = admit(generation, database);
		assert.ok(document);
		assert.ok(gainAttributes(document.root).every(value => value === 4));
		for (const track of waveTracks(document.root)) {
			const field = (audacityXmlAttributes(track) as { name: string; value: unknown }[]).filter(attribute => attribute.name === 'gain').at(-1);
			assert.ok(field);
			field.value = gain;
		}
		const encoded = encodeAudacityBinaryXml(generation === 'aup3' ? { roots: [{ kind: 'node', node: document.root }] } : document.root);
		if (generation === 'aup3') writeAup3Document(database, encoded, { autosave: false });
		else writeAup4Document(database, encoded, { autosave: false, now: 0 });
		return database.export();
	} finally { database.close(); }
}

async function reopen(generation: Generation, bytes: Uint8Array) {
	const database = new SQL.Database(bytes);
	try {
		const { document } = admit(generation, database);
		assert.ok(document);
		const decoded = await decodeAudacityProjectTree(document.root, (id: number) => readAup4SampleBlock(database, id), { sourceGeneration: generation });
		return { ...decoded, gains: gainAttributes(document.root) };
	} finally { database.close(); }
}

for (const { generation, width, gain, pan } of [
	{ generation: 'aup4', width: 2, gain: 8, pan: 0 },
	{ generation: 'aup3', width: 1, gain: 16, pan: .3 },
	{ generation: 'aup4', width: 2, gain: 17, pan: 0 },
	{ generation: 'aup3', width: 1, gain: 10 ** (36 / 20), pan: -.3 },
] as const) test(`${generation} round trips fader ${gain} after a nonlinear track rack`, async context => {
	const source = Array.from({ length: width }, (_, channel) => Float32Array.from({ length: frames }, (_, frame) => (
		.028 * Math.sin(2 * Math.PI * (750 + 690 * channel) * frame / sampleRate)
	)));
	const distortion = createEffect('audacity-distortion', { id: 'authored-distortion', params: {
		mode: 'hard-clipping', thresholdDb: -30, parameter1: 0, parameter2: 100, dcBlock: false,
	} });
	const project = createSoundscaperProject({ id: 'master-direct-mix', sampleRate,
		sources: [{ id: 'pcm', channelCount: width, sampleRate, frameCount: frames }],
		clips: [{ id: 'cut', sourceId: 'pcm', durationFrames: frames, sourceDurationFrames: frames }],
		tracks: [{ id: 'track', name: 'Saturating voice', clipIds: ['cut'], gain: 4, pan, effects: [distortion] }],
	});
	const controlFile = write(generation, project, new Map([['pcm', source]]));
	const control = await reopen(generation, controlFile.bytes);
	const nativeFile = editNativeFaders(generation, controlFile.bytes, gain);
	const imported = await reopen(generation, nativeFile);
	assert.deepEqual(imported.gains, Array.from({ length: width }, () => gain));
	assert.deepEqual(imported.sources[0]?.channels, source);
	assert.equal(imported.project.clips[0]?.gain, 1);
	const [importedTrack] = imported.project.tracks;
	assert.ok(importedTrack?.type === 'audio' && Array.isArray(importedTrack.effects));
	assert.equal(importedTrack.gain, 4);
	assert.equal(importedTrack.pan, pan);
	assert.equal(importedTrack.effects[0]?.type, 'audacity-distortion');
	const group = imported.project.mixer.groups[0];
	assert.ok(group);
	assert.equal(group.gain, Math.min(gain / 4, 4));
	const outputLevel = gain > 16 ? gain / 16 : 1;
	assert.equal(group.envelope[0]?.value ?? 1, outputLevel);

	const product = importSoundscaperAudacityProject(imported.project);
	assert.deepEqual(product.automationLanes, []);
	const groupOutput = product.mixer.edges.find(edge => edge.source.kind === 'mixer-node' && edge.source.id === group.id);
	assert.ok(groupOutput);
	assert.equal(groupOutput.level, outputLevel);
	const exportPcm = new Map<string, Float32Array[]>(imported.sources.flatMap(row => row.channels ? [[row.sourceId, row.channels]] : []));
	const legacyExported = await reopen(generation, write(generation, imported.project, exportPcm).bytes);
	assert.deepEqual(legacyExported.gains, imported.gains);
	assert.deepEqual(legacyExported.sources[0]?.channels, source);
	const exported = write(generation, product, exportPcm);
	assert.ok(!exported.compatibilityReport?.items.some((item: { code?: string }) => ['MIXER_GROUPS_OMITTED', 'MIXER_ROUTES_OMITTED'].includes(item.code ?? '')));
	const reopened = await reopen(generation, exported.bytes);
	assert.deepEqual(reopened.gains, imported.gains);
	assert.deepEqual(reopened.sources[0]?.channels, source);
	const [exportedTrack] = reopened.project.tracks;
	assert.ok(exportedTrack?.type === 'audio' && Array.isArray(exportedTrack.effects));
	assert.equal(exportedTrack.effects[0]?.type, 'audacity-distortion');
	const edited = { ...product, mixer: { ...product.mixer, groups: product.mixer.groups.map(group => ({ ...group, pan: .25 })) } };
	const editedPlan = createAup4ExportPlan(edited);
	assert.equal(editedPlan.project.tracks[0]?.gain, 4);
	assert.ok(editedPlan.compatibilityReport.items.some((item: { code: string }) => item.code === 'MIXER_GROUPS_OMITTED'));
	if (outputLevel > 1) for (const change of [{ level: 1 }, { channelMap: [1, 0] }]) {
		const edges = product.mixer.edges.map(edge => edge === groupOutput ? { ...edge, ...change } : edge);
		const changedOutput = createAup4ExportPlan({ ...product, mixer: { ...product.mixer, edges } });
		assert.equal(changedOutput.project.tracks[0]?.gain, 4);
		assert.ok(changedOutput.compatibilityReport.items.some((item: { code: string }) => item.code === 'MIXER_GROUPS_OMITTED'));
	}
	await assert.rejects(() => reopen(generation, editNativeFaders(generation, controlFile.bytes, 65)), { code: 'UNSUPPORTED_TRACK_GAIN' });

	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	try {
		const playback = await engine.getAudioContext({ resume: false });
		assert.ok(playback instanceof AudioContext);
		const buffer = playback.createBuffer(width, frames, sampleRate);
		for (const [channel, values] of source.entries()) buffer.copyToChannel(values, channel);
		async function render(document: Parameters<typeof projectForRuntimeConsumers>[0], sourceId: string, trackId: string | null = null) {
			await engine.loadProject(projectForRuntimeConsumers(document), new Map([[sourceId, buffer]]));
			const mixed = await engine.renderMix({ startFrame: 0, endFrame: frames, trackId, includeMaster: trackId === null });
			assert.ok(mixed instanceof AudioBuffer);
			return [mixed.getChannelData(0).slice(), mixed.getChannelData(1).slice()];
		}
		const reference = await render(control.project, control.sources[0]!.sourceId);
		const expected = reference.map(channel => channel.map(value => value * Math.fround(gain / 4)));
		if (outputLevel > 1) {
			const preRack = { ...control.project, clips: control.project.clips.map(clip => ({ ...clip, gain: gain / 4 })) };
			const misplaced = await render(preRack, control.sources[0]!.sourceId);
			assert.ok(misplaced.some((channel, index) => channel.some((sample, frame) => Math.abs(sample - expected[index]![frame]!) > .05)));
			const muted = { ...product, tracks: product.tracks.map(track => ({ ...track, mute: true })) };
			assert.ok((await render(muted, imported.sources[0]!.sourceId)).every(channel => channel.every(value => value === 0)));
		}
		assert.deepEqual(await render(imported.project, imported.sources[0]!.sourceId), expected);
		assert.deepEqual(await render(product, imported.sources[0]!.sourceId), expected);
		assert.deepEqual(await render(product, imported.sources[0]!.sourceId, product.tracks[0]!.id), expected);
		assert.deepEqual(await render(importSoundscaperAudacityProject(reopened.project), reopened.sources[0]!.sourceId), expected);
	} finally { await native.dispose(); }
});
