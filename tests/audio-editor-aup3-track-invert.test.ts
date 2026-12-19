/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock } from '../src/common/editor/aup4-database.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import type { NativeProjectDocument } from '../src/common/editor/controller/document/native-project-types.ts';
import type { Aup4CompatibilityReport } from '../src/common/editor/controller/shared/app-helpers.ts';
import { createEffect } from '../src/common/editor/effects.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';

const sampleRate = 48_000;
const pcm = [
	Float32Array.of(0.125, -0.25, 0.375, -0.5, 0.625, -0.75, 0.875, -1),
	Float32Array.of(-0.25, 0.5, -0.75, 1, -0.125, 0.375, -0.625, 0.875),
];

function fixtureProject() {
	const cut = { sourceId: 'source', sourceStartFrame: 0, durationFrames: 8, sourceDurationFrames: 8 };
	return createSoundscaperProject({ id: 'project-a', sampleRate,
		sources: [{ kind: 'audio', id: 'source', sampleRate, channelCount: 2, frameCount: 8 }],
		clips: [
			{ ...cut, id: 'take-a', title: 'Track invert', timelineStartFrame: 0 },
			{ ...cut, id: 'take-b', title: 'Double invert', timelineStartFrame: 4, inverted: true },
			{ ...cut, id: 'take-c', title: 'Original source', timelineStartFrame: 0 },
		],
		tracks: [
			{ id: 'inverted', name: 'Inverted track', clipIds: ['take-a', 'take-b'], effects: [
				createEffect('audacity-invert', { id: 'invert' }),
				createEffect('audacity-compressor', { id: 'bypassed-compressor', enabled: false }),
			] },
			{ id: 'dry', name: 'Dry track', clipIds: ['take-c'] },
		],
	});
}

async function exportAndReopen(project: ReturnType<typeof fixtureProject>, generation: 'aup3' | 'aup4') {
	const database = new SQL.Database();
	try {
		if (generation === 'aup3') initializeAup3Database(database);
		else initializeAup4Database(database);
		const entry = { projectId: 'native', database, pool: null, targetGeneration: generation };
		const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const context = { id: 'save', checkCancelled() {}, progress() {} };
		let portableBytes: Uint8Array | undefined;
		const fixture = createFixture({
			getProject: () => project as unknown as NativeProjectDocument,
			loadStoredSourceChannels: async (_store, source) => {
				assert.equal(source.id, 'source');
				return pcm;
			},
			createAup4Client: () => ({ ...createFixture().runtime.createAup4Client({}),
				writeSnapshot: async (_id, current, sources) => {
					const { snapshotId } = writer.begin({ projectId: entry.projectId, project: current, autosave: false }, context);
					for await (const source of sources) writer.appendSource({ projectId: entry.projectId, snapshotId, source }, context);
					return writer.finalize({ projectId: entry.projectId, snapshotId }, context);
				},
				export: async () => {
					const validation = generation === 'aup3' ? prepareAup3PortableExport(database) : prepareAup4PortableExport(database);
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
			const validation = generation === 'aup3' ? prepareAup3PortableExport(reopened) : prepareAup4PortableExport(reopened);
			assert.ok(validation.document);
			const decoded = await decodeAudacityProjectTree(validation.document.root, (id: number) => readAup4SampleBlock(reopened, id), {
				sourceGeneration: generation,
			});
			assert.ok(Array.isArray(result.compatibilityReport?.items));
			const reportItems: Aup4CompatibilityReport['items'] = result.compatibilityReport.items;
			const imported = importSoundscaperAudacityProject(decoded.project);
			const effects = imported.tracks.flatMap(track => track.type === 'audio' ? track.effects : []);
			return { decoded, effects, reportItems };
		} finally { reopened.close(); }
	} finally { database.close(); }
}

function inspectClips(decoded: Awaited<ReturnType<typeof exportAndReopen>>['decoded']) {
	return decoded.project.clips.map(clip => {
		const source = decoded.sources.find(source => source.sourceId === clip.sourceId);
		assert.ok(source?.channels);
		return {
			title: clip.title,
			timelineStartFrame: clip.timelineStartFrame,
			durationFrames: clip.durationFrames,
			sourceStartFrame: clip.sourceStartFrame,
			inverted: clip.inverted,
			channels: source.channels,
		};
	});
}

test('saving AUP3 retains track Invert through exact signed PCM, including overlaps and source sharing', async () => {
	const project = fixtureProject();
	const projectBefore = structuredClone(project);
	const originalPcm = pcm.map(channel => channel.slice());
	const { decoded, effects, reportItems } = await exportAndReopen(project, 'aup3');
	const samples = inspectClips(decoded);
	assert.deepEqual(samples.map(({ title, timelineStartFrame, durationFrames, sourceStartFrame, inverted }) =>
		[title, timelineStartFrame, durationFrames, sourceStartFrame, inverted]), [
		['Track invert', 0, 8, 0, false],
		['Double invert', 4, 8, 0, false],
		['Original source', 0, 8, 0, false],
	]);
	assert.deepEqual(samples[0]?.channels, pcm.map(channel => channel.map(sample => -sample)));
	assert.deepEqual(samples[1]?.channels, pcm);
	assert.deepEqual(samples[2]?.channels, pcm);
	assert.equal(reportItems.some(item => item.code === 'AUP3_REALTIME_EFFECTS_OMITTED'), false);
	const conversion = reportItems.find(item => item.code === 'AUP3_TRACK_INVERT_RENDERED');
	assert.equal(conversion?.severity, 'info');
	assert.deepEqual(conversion?.scope, { kind: 'track', trackId: 'inverted', effectId: 'invert' });
	assert.ok(!effects.some(effect => effect.type === 'audacity-invert'));
	assert.ok(effects.some(effect => effect.type === 'audacity-compressor' && !effect.enabled));
	assert.deepEqual(project, projectBefore);
	assert.deepEqual(pcm, originalPcm);
});

test('saving AUP4 still keeps editable Invert and the authored clip polarity', async () => {
	const project = fixtureProject();
	const { decoded, effects, reportItems } = await exportAndReopen(project, 'aup4');
	const samples = inspectClips(decoded);
	assert.deepEqual(samples[0]?.channels, pcm);
	assert.deepEqual(samples[1]?.channels, pcm.map(channel => channel.map(sample => -sample)));
	assert.deepEqual(samples[2]?.channels, pcm);
	assert.ok(effects.some(effect => effect.type === 'audacity-invert' && effect.enabled));
	assert.equal(reportItems.some(item => item.code === 'AUP3_TRACK_INVERT_RENDERED'), false);
});

for (const mode of ['rack bypass', 'active nonlinear neighbor', 'active clip effect', 'opaque rack'] as const) {
	test(`saving AUP3 keeps the appropriate Invert omission with ${mode}`, async () => {
		const original = fixtureProject();
		const [invertingTrack, dryTrack] = original.tracks;
		assert.ok(invertingTrack?.type === 'audio' && dryTrack?.type === 'audio');
		const [invert] = invertingTrack.effects;
		assert.ok(invert);
		const track = {
			...invertingTrack,
			effectsActive: mode !== 'rack bypass',
			effects: mode === 'active nonlinear neighbor'
				? [invert, createEffect('audacity-compressor', { id: 'active-compressor' })] : invertingTrack.effects,
			opaqueExtensions: mode === 'opaque rack' ? { effects: [{ kind: 'node', node: { name: 'effects', content: [] } }] }
				: invertingTrack.opaqueExtensions,
		};
		const clips = mode === 'active clip effect' ? original.clips.map(clip => clip.id === 'take-a'
			? { ...clip, effects: [createEffect('audacity-compressor', { id: 'clip-compressor' })] } : clip) : original.clips;
		const project = createSoundscaperProject({ ...original, tracks: [track, dryTrack], clips });
		const { decoded, effects, reportItems } = await exportAndReopen(project, 'aup3');
		assert.deepEqual(inspectClips(decoded)[0]?.channels, pcm);
		assert.equal(reportItems.some(item => item.code === 'AUP3_TRACK_INVERT_RENDERED'), false);
		const omission = reportItems.find(item => item.code === 'AUP3_REALTIME_EFFECTS_OMITTED');
		assert.equal(omission?.severity, mode === 'rack bypass' ? 'info' : 'warning');
		if (mode === 'active nonlinear neighbor') {
			assert.ok(effects.some(effect => effect.type === 'audacity-compressor' && effect.enabled));
		}
	});
}
