/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAup3Fixture } from './aup3-fixture.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { audacityXmlAttribute, audacityXmlChildren } from '../src/common/editor/audacity-binary-xml.js';
import { decodeAudacitySampleBlock } from '../src/common/editor/audacity-sample-block.js';
import { aup4TrackGainForExport } from '../src/common/editor/aup4-profile-values.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import {
	initializeAup4Database, prepareAudacitySerializedDatabase, prepareAup4PortableExport, readAup4SampleBlock, upgradeAudacityProjectDatabase,
} from '../src/common/editor/aup4-database.js';
import { streamAup4SourceAudio } from '../src/common/editor/aup4-import-audio.ts';
import { readAup4ImportSamples } from '../src/common/editor/aup4-import-sample-reader.ts';
import type { Aup4ImportSourcePlan } from '../src/common/editor/aup4-import-plan.ts';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import type { Aup4SnapshotSource } from '../src/common/editor/controller/document/native-project-types.ts';
import { validateAudioEditorProjectV17 } from '../src/common/editor/project-v17-validation.ts';

function assertNativeExport(
	project: Awaited<ReturnType<typeof decodeAudacityProjectTree>>['project'],
	sources: readonly Aup4SnapshotSource[],
	gain: number,
	timing: readonly {
		readonly name: string;
		readonly offset: number;
		readonly trimLeft: number;
		readonly samples: readonly number[];
	}[],
) {
	const database = new SQL.Database();
	try {
		initializeAup4Database(database);
		const entry = { projectId: 'native', database, pool: null, targetGeneration: 'aup4' };
		const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const context = { id: 'snapshot', checkCancelled() {}, progress() {} };
		const { snapshotId } = writer.begin({ projectId: entry.projectId, project, autosave: false }, context);
		for (const source of sources) writer.appendSource({ projectId: entry.projectId, snapshotId, source }, context);
		const receipt = writer.finalize({ projectId: entry.projectId, snapshotId }, context);
		assert.ok(!receipt.compatibilityReport.items.some((item: { code: string }) => item.code === 'PROJECT_BIN_OMITTED'));
		const { document } = prepareAup4PortableExport(database);
		assert.ok(document);
		const [track] = audacityXmlChildren(document.root, 'wavetrack');
		assert.equal(audacityXmlAttribute(track, 'gain'), gain);
		const clips = audacityXmlChildren(track, 'waveclip');
		assert.deepEqual(clips.map((clip: unknown) => audacityXmlAttribute(clip, 'name')), timing.map(clip => clip.name));
		for (const [index, original] of timing.entries()) {
			const clip = clips[index];
			assert.deepEqual(['offset', 'trimLeft', 'trimRight'].map(key => audacityXmlAttribute(clip, key)),
				[original.offset, original.trimLeft, 0]);
			const [sequence] = audacityXmlChildren(clip, 'sequence');
			assert.equal(audacityXmlAttribute(sequence, 'numsamples'), original.samples.length);
			const [reference] = audacityXmlChildren(sequence, 'waveblock');
			const block = readAup4SampleBlock(database, Number(audacityXmlAttribute(reference, 'blockid')));
			assert.ok(block);
			assert.deepEqual(decodeAudacitySampleBlock(block.samples, block.sampleformat), Float32Array.from(original.samples));
		}
	} finally { database.close(); }
}

for (const gain of [1, 100, 257]) for (const planAudio of [false, true]) test(`saved Audacity audio wholly before zero remains in Project Bin (gain ${gain}, streamed ${String(planAudio)})`, async () => {
	const samples = [0.25, -0.5, 0.75, 0];
	const original = { name: 'Hidden cut', offset: -1, trimLeft: 0, samples };
	const bytes = await createAup3Fixture({ SQL, tracks: [{ name: 'Hidden take', gain, clips: [original] }] });
	const database = new SQL.Database(prepareAudacitySerializedDatabase(bytes));
	try {
		const validation = upgradeAudacityProjectDatabase(database).validation;
		assert.equal(database.exec('SELECT length(samples) FROM sampleblocks')[0]?.values[0]?.[0], 16);
		let sequence = 0;
		const decoded = await decodeAudacityProjectTree(validation.document.root, (block: number) => readAup4SampleBlock(database, block), {
			sourceGeneration: 'aup3', planAudio, idFactory: (prefix: string) => `${prefix}-${++sequence}`,
		});
		assert.ok(validateAudioEditorProjectV17(decoded.project));
		assert.equal(decoded.project.clips.length, 0);
		assert.equal(decoded.project.projectBin.clips.length, 1);
		assert.equal(decoded.project.sources.length, 1);
		assert.equal(decoded.sources.length, 1);
		const clip = decoded.project.projectBin.clips[0]!;
		assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.sourceDurationFrames, clip.durationFrames], [0, 0, 4, 4]);
		assert.equal(clip.gain, 1);
		assert.equal(decoded.project.mixer.groups.length, 0);
		const track = decoded.project.tracks[0];
		assert.ok(track?.type === 'audio');
		assert.deepEqual(track.clipIds, []);
		assert.equal(track.gain, Math.min(gain, 4));
		assert.equal(aup4TrackGainForExport(track), gain);
		assert.ok(decoded.warnings.some((warning: string) => /before time zero.*Project Bin/u.test(warning)));
		let channel: Float32Array;
		if (planAudio) {
			const source = decoded.sources[0] as Aup4ImportSourcePlan;
			const actual: number[] = [];
			for await (const chunk of streamAup4SourceAudio(source, (block, offset, frames) => readAup4ImportSamples(database, block, offset, frames))) {
				actual.push(...chunk[0]!);
			}
			channel = Float32Array.from(actual);
		} else {
			const decodedChannel = decoded.sources[0]?.channels?.[0];
			assert.ok(decodedChannel);
			channel = decodedChannel;
		}
		assert.deepEqual([...channel], samples);
		assertNativeExport(decoded.project, [{ sourceId: clip.sourceId, sampleRate: 48_000, channels: [channel] }], gain, [original]);
	} finally { database.close(); }
});

for (const gain of [256, 257]) test(`an Audacity fader of ${gain} with a clip crossing zero and another in Project Bin`, async () => {
	const sampleRate = 48_000;
	const samples = [0.125, -0.25, 0.375, -0.5];
	const originals = [
		{ name: 'Before zero', offset: -1, trimLeft: 0, samples },
		{ name: 'Crossing zero', offset: -2 / sampleRate, trimLeft: 0, samples },
	];
	const bytes = await createAup3Fixture({ SQL, sampleRate, tracks: [{ name: 'Two takes', gain,
		clips: originals }] });
	const database = new SQL.Database(prepareAudacitySerializedDatabase(bytes));
	try {
		const { document } = upgradeAudacityProjectDatabase(database).validation;
		const opening = decodeAudacityProjectTree(document.root, (block: number) => readAup4SampleBlock(database, block), { sourceGeneration: 'aup3' });
		if (gain === 257) {
			await assert.rejects(opening, { code: 'UNSUPPORTED_TRACK_GAIN' });
			return;
		}
		const { project, sources } = await opening;
		const [clip] = project.clips, [hidden] = project.projectBin.clips;
		assert.ok(clip && hidden);
		assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.sourceDurationFrames, clip.durationFrames, clip.gain], [0, 2, 2, 2, 1]);
		assert.deepEqual([hidden.timelineStartFrame, hidden.sourceStartFrame, hidden.sourceDurationFrames, hidden.durationFrames, hidden.gain], [0, 0, 4, 4, 1]);
		assert.deepEqual(project.tracks[0]?.clipIds, [clip.id]);
		assert.equal(sources.length, 2);
		const inputs = sources.map(({ sourceId, channels }) => {
			assert.ok(channels);
			assert.deepEqual(channels, [Float32Array.from(samples)]);
			return { sourceId, sampleRate, channels };
		});
		assertNativeExport(project, inputs, 256, [
			originals[0]!, { ...originals[1]!, trimLeft: 2 / sampleRate },
		]);
	} finally { database.close(); }
});
