/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { initializeAup3Database, prepareAup3PortableExport } from '../src/common/editor/aup3-database.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { initializeAup4Database, prepareAup4PortableExport, readAup4SampleBlock } from '../src/common/editor/aup4-database.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import type { NativeAup4Client } from '../src/common/editor/controller/document/native-project-types.ts';
import { createAudioSource } from '../src/common/editor/project-media-factory.ts';
import { createStreamingWindowedSincResampler } from '../src/common/editor/resample.js';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { SQL } from './helpers/aup4-database-harness.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;
const nativeRate = 8_960;
const originalPcm = createFixtureSamples(21, (frame) => (frame % 8 - 3) / 8);
const companionPcm = Float32Array.of(.125, -.25, .375, -.5);

for (const generation of ['aup3', 'aup4'] as const) test(`File Export ${generation} preserves exact mixed-rate source boundaries at a half sample`, async context => {
	const database = new SQL.Database();
	try {
		if (generation === 'aup3') initializeAup3Database(database);
		else initializeAup4Database(database);
		const entry = { projectId: 'native', database, pool: null, targetGeneration: generation };
		const snapshots = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const snapshotContext = { id: 'save', checkCancelled() {}, progress() {} };
		const client: NativeAup4Client = { ...createFixture().runtime.createAup4Client({}),
			async writeSnapshot(_id, current, sources) {
				const { snapshotId } = snapshots.begin({ projectId: entry.projectId, project: current, autosave: false }, snapshotContext);
				for await (const source of sources) snapshots.appendSource({ projectId: entry.projectId, snapshotId, source }, snapshotContext);
				return snapshots.finalize({ projectId: entry.projectId, snapshotId }, snapshotContext);
			},
			async export() {
				const validation = generation === 'aup3' ? prepareAup3PortableExport(database) : prepareAup4PortableExport(database);
				return { bytes: database.export(), validation: { ...validation } };
			},
		};
		const { controller, store } = await controllerSession(context, { aup4Client: client });
		const source = createAudioSource({ id: 'source', storageKey: 'source', sampleRate: nativeRate, frameCount: originalPcm.length, channelCount: 1 });
		const companion = createAudioSource({ id: 'companion', storageKey: 'companion', sampleRate, frameCount: companionPcm.length, channelCount: 1 });
		for (const [media, samples] of [[source, originalPcm], [companion, companionPcm]] as const) {
			const writer = await store.beginSourceWrite(media.storageKey, media);
			await writer.write([samples]); await writer.commit();
		}
		const authored = createSoundscaperProject({ sampleRate, sources: [source, companion],
			clips: [{ id: 'full', sourceId: source.id, timelineStartFrame: 9_600, durationFrames: 113, sourceDurationFrames: 21 },
				{ id: 'trimmed', sourceId: source.id, timelineStartFrame: 24_000, durationFrames: 75,
					sourceStartFrame: 7, sourceDurationFrames: 14, trimStartFrames: 1 },
				{ id: 'reversed', sourceId: source.id, timelineStartFrame: 36_000, durationFrames: 75,
					sourceStartFrame: 7, sourceDurationFrames: 14, trimStartFrames: 1, reversed: true },
				{ id: 'companion-clip', sourceId: companion.id, timelineStartFrame: 48_000, durationFrames: 4, sourceDurationFrames: 4 }],
			tracks: [{ id: 'track', clipIds: ['full', 'trimmed', 'reversed', 'companion-clip'] }],
		});
		await controller.actions.project.open(authored);
		const save = generation === 'aup3' ? controller.actions.project.saveAup3 : controller.actions.project.saveAup4;
		let bytes: ArrayBuffer | undefined;
		const saved = await save({ useFileSystemAccess: false, saveFile: async request => {
			assert.ok(request.blob instanceof Blob);
			bytes = await request.blob.arrayBuffer();
			return { fileName: request.suggestedName, size: request.blob.size };
		} });
		assert.ok(saved && !('cancelled' in saved) && bytes);
		const reopened = new SQL.Database(new Uint8Array(bytes));
		try {
			const validation = generation === 'aup3' ? prepareAup3PortableExport(reopened) : prepareAup4PortableExport(reopened);
			assert.ok(validation.document);
			const { project, sources } = await decodeAudacityProjectTree(validation.document.root,
				(id: number) => readAup4SampleBlock(reopened, id), { sourceGeneration: generation });
			assert.deepEqual(project.clips.map(clip => [clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame,
				clip.sourceDurationFrames, clip.trimStartFrames, clip.trimEndFrames]),
				[[9_600, 113, 0, 113, 0, 0], [24_000, 75, 6, 75, 6, 0], [36_000, 75, 0, 75, 0, 6], [48_000, 4, 0, 4, 0, 0]]);
			assert.deepEqual(sources.map(source => source.sampleRate), [sampleRate, sampleRate, sampleRate, sampleRate]);
			const resampler = createStreamingWindowedSincResampler(nativeRate, sampleRate, 1);
			const [head] = resampler.push([originalPcm]), [tail] = resampler.finish(113);
			assert.ok(head && tail);
			const expected = Float32Array.from([...head, ...tail]);
			assert.equal(expected.length, 113);
			assertPcmChannelsEqual(sources[0]?.channels, [expected]);
			assertPcmChannelsEqual(sources[1]?.channels, [expected.slice(32)]);
			assertPcmChannelsEqual(sources[2]?.channels, [expected.slice(32).reverse()]);
			assertPcmChannelsEqual(sources[3]?.channels, [companionPcm]);
		} finally { reopened.close(); }
	} finally { database.close(); }
});
