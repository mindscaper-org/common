/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { initializeAup3Database, prepareAup3PortableExport, writeAup3Document } from '../src/common/editor/aup3-database.ts';
import { audacityXmlAttribute, audacityXmlAttributes, audacityXmlChildren, encodeAudacityBinaryXml } from '../src/common/editor/audacity-binary-xml.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock, writeAup4Document } from '../src/common/editor/aup4-database.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import { applyAudacityPostRackFaderStages } from '../src/common/editor/aup4-post-rack-faders.ts';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { createEffect } from '../src/common/editor/effects.js';
import { createDefaultMixerGraphV21, MIXER_GRAPH_V21_MAX_ITEMS, validateMixerGraphV21 } from '../src/common/editor/mixer-graph-v21.ts';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { createFixtureArray, createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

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

for (const { generation, width, gain, pan, rack } of [
	{ generation: 'aup4', width: 2, gain: 8, pan: 0, rack: true },
	{ generation: 'aup3', width: 1, gain: 16, pan: .3, rack: true },
	{ generation: 'aup4', width: 2, gain: 17, pan: 0, rack: true },
	{ generation: 'aup3', width: 1, gain: 10 ** (36 / 20), pan: -.3, rack: true },
	{ generation: 'aup4', width: 2, gain: 65, pan: 0, rack: true },
	{ generation: 'aup3', width: 1, gain: 256, pan: .3, rack: true },
	{ generation: 'aup4', width: 2, gain: 65, pan: .15, rack: false },
	{ generation: 'aup3', width: 1, gain: 256, pan: -.3, rack: false },
] as const) test(`${generation} round trips fader ${gain} ${rack ? 'after a nonlinear track rack' : 'without a track rack'}`, async context => {
	const source = Array.from({ length: width }, (_, channel) => createFixtureSamples(frames, (frame) => (
		.028 * Math.sin(2 * Math.PI * (750 + 690 * channel) * frame / sampleRate)
	)));
	const distortion = createEffect('audacity-distortion', { id: 'authored-distortion', params: {
		mode: 'hard-clipping', thresholdDb: -30, parameter1: 0, parameter2: 100, dcBlock: false,
	} });
	const project = createSoundscaperProject({ id: 'master-direct-mix', sampleRate,
		sources: [{ id: 'pcm', channelCount: width, sampleRate, frameCount: frames }],
		clips: [{ id: 'cut', sourceId: 'pcm', durationFrames: frames, sourceDurationFrames: frames }],
		tracks: [{ id: 'track', name: 'Voice', clipIds: ['cut'], gain: 4, pan, effects: rack ? [distortion] : [] }],
	});
	const controlFile = write(generation, project, new Map([['pcm', source]]));
	const control = await reopen(generation, controlFile.bytes);
	const nativeFile = editNativeFaders(generation, controlFile.bytes, gain);
	const imported = await reopen(generation, nativeFile);
	assert.deepEqual(imported.gains, createFixtureArray(width, () => gain));
	assert.deepEqual(imported.sources[0]?.channels, source);
	assert.equal(imported.project.clips[0]?.gain, 1);
	const [importedTrack] = imported.project.tracks;
	assert.ok(importedTrack?.type === 'audio' && Array.isArray(importedTrack.effects));
	assert.equal(importedTrack.gain, 4);
	assert.equal(importedTrack.pan, pan);
	assert.deepEqual(importedTrack.effects.map(effect => effect.type), rack ? ['audacity-distortion'] : []);
	const group = imported.project.mixer.groups[0];
	assert.ok(group);
	assert.equal(group.gain, Math.min(gain / 4, 4));
	const outputLevel = gain > 16 ? gain / 16 : 1;
	assert.equal(group.envelope[0]?.value ?? 1, outputLevel);

	const product = importSoundscaperAudacityProject(imported.project);
	assert.deepEqual(product.automationLanes, []);
	const groupOutput = product.mixer.edges.find(edge => edge.source.kind === 'mixer-node' && edge.source.id === group.id);
	assert.ok(groupOutput);
	assert.equal(groupOutput.level, Math.min(outputLevel, 4));
	assert.equal(product.mixer.groups.length, outputLevel > 4 ? 2 : 1);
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
	assert.deepEqual(exportedTrack.effects.map(effect => effect.type), rack ? ['audacity-distortion'] : []);
	const edited = { ...product, mixer: { ...product.mixer, groups: product.mixer.groups.map(group => ({ ...group, pan: .25 })) } };
	const editedPlan = createAup4ExportPlan(edited);
	assert.equal(editedPlan.project.tracks[0]?.gain, 4);
	assert.ok(editedPlan.compatibilityReport.items.some((item: { code: string }) => item.code === 'MIXER_GROUPS_OMITTED'));
	if (outputLevel > 1) for (const change of [{ enabled: false }, { channelMap: [1, 0] }]) {
		const edges = product.mixer.edges.map(edge => edge === groupOutput ? { ...edge, ...change } : edge);
		const changedOutput = createAup4ExportPlan({ ...product, mixer: { ...product.mixer, edges } });
		assert.equal(changedOutput.project.tracks[0]?.gain, 4);
		assert.ok(changedOutput.compatibilityReport.items.some((item: { code: string }) => item.code === 'MIXER_GROUPS_OMITTED'));
	}
	await assert.rejects(() => reopen(generation, editNativeFaders(generation, controlFile.bytes, 257)), { code: 'UNSUPPORTED_TRACK_GAIN' });
	let editedLevel: ReturnType<typeof importSoundscaperAudacityProject> | undefined;
	let editedRoundTrip: Awaited<ReturnType<typeof reopen>> | undefined;
	if (outputLevel > 1 && outputLevel <= 4) {
		const edges = product.mixer.edges.map(edge => edge === groupOutput ? { ...edge, level: .5 } : edge);
		editedLevel = { ...product, mixer: { ...product.mixer, edges } };
		const updated = await reopen(generation, write(generation, editedLevel, exportPcm).bytes);
		assert.deepEqual(updated.gains, createFixtureArray(width, () => 8));
		assert.deepEqual(updated.sources[0]?.channels, source);
	} else if (gain === 65) {
		const next = groupOutput.destination;
		assert.ok(next.kind === 'mixer-node');
		const editFollowingOutput = (level: number) => ({ ...product, mixer: { ...product.mixer, edges: product.mixer.edges.map(edge =>
			edge.source.kind === 'mixer-node' && edge.source.id === next.id ? { ...edge, level } : edge) } });
		editedLevel = editFollowingOutput(1.3);
		editedRoundTrip = await reopen(generation, write(generation, editedLevel, exportPcm).bytes);
		assert.deepEqual(editedRoundTrip.gains, [84.5, 84.5]);
		assert.deepEqual(editedRoundTrip.sources[0]?.channels, source);
		const underflow = createAup4ExportPlan(editFollowingOutput(2 ** -151));
		assert.ok(underflow.compatibilityReport.items.some((item: { code: string }) => item.code === 'MIXER_GROUPS_OMITTED'));
	}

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
		if (editedLevel) {
			const edited = await render(editedLevel, imported.sources[0]!.sourceId);
			if (editedRoundTrip) {
				const reopenedEdited = await render(importSoundscaperAudacityProject(editedRoundTrip.project), editedRoundTrip.sources[0]!.sourceId);
				for (const [channelIndex, channel] of edited.entries()) for (const [frame, sample] of channel.entries()) {
					assert.ok(Math.abs(sample - reopenedEdited[channelIndex]![frame]!) <= Math.abs(sample) * 2 ** -22);
				}
			} else assert.deepEqual(edited, reference.map(channel => channel.map(value => value * 2)));
		}
		if (outputLevel > 1) {
			if (rack) {
				const preRack = { ...control.project, clips: control.project.clips.map(clip => ({ ...clip, gain: gain / 4 })) };
				const misplaced = await render(preRack, control.sources[0]!.sourceId);
				assert.ok(misplaced.some((channel, index) => channel.some((sample, frame) => Math.abs(sample - expected[index]![frame]!) > .05)));
			}
			const muted = { ...product, tracks: product.tracks.map(track => ({ ...track, mute: true })) };
			assert.ok((await render(muted, imported.sources[0]!.sourceId)).every(channel => channel.every(value => value === 0)));
		}
		assert.deepEqual(await render(imported.project, imported.sources[0]!.sourceId), expected);
		assert.deepEqual(await render(product, imported.sources[0]!.sourceId), expected);
		assert.deepEqual(await render(product, imported.sources[0]!.sourceId, product.tracks[0]!.id), expected);
		assert.deepEqual(await render(importSoundscaperAudacityProject(reopened.project), reopened.sources[0]!.sourceId), expected);
	} finally { await native.dispose(); }
});

test('Audacity extra fader group uses exactly the remaining production assignment slot', () => {
	const group = { id: 'authored-fader-group', name: 'Saturating voice', gain: 4, color: '#4f87c8', pan: 0,
		mute: false, solo: false, collapsed: true, effectsActive: true, effects: [], channelCount: 2 };
	const stages = new Map([[group.id, { level: 65 / 16, followingGroupId: 'authored-fader-stage' }]]);
	for (const trackCount of [MIXER_GRAPH_V21_MAX_ITEMS - 3, MIXER_GRAPH_V21_MAX_ITEMS - 2]) {
		const audioTracks = createFixtureArray(trackCount, (index) => ({ id: `track-${index}`, channelCount: 2 }));
		const base = createDefaultMixerGraphV21(audioTracks, 2);
		const groupEndpoint = { kind: 'mixer-node', id: group.id } as const;
		const [input, ...edges] = base.edges;
		assert.ok(input);
		const mixer = { ...base, groups: [group], edges: [{ ...input, destination: groupEndpoint }, ...edges, {
			...input, id: 'assignment:fader-group:master', source: groupEndpoint, destination: { kind: 'master' } as const,
		}] };
		assert.ok(validateMixerGraphV21(mixer, { audioTracks, masterChannels: 2 }));
		if (mixer.edges.length === MIXER_GRAPH_V21_MAX_ITEMS) {
			assert.throws(() => applyAudacityPostRackFaderStages(mixer, stages), { code: 'UNSUPPORTED_TRACK_GAIN' });
		} else {
			const projected = applyAudacityPostRackFaderStages(mixer, stages);
			assert.equal(projected.groups.length, 2);
			assert.equal(projected.edges.length, MIXER_GRAPH_V21_MAX_ITEMS);
			assert.ok(validateMixerGraphV21(projected, { audioTracks, masterChannels: 2 }));
		}
	}
});
