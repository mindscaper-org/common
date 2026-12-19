/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAup3Fixture } from './aup3-fixture.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { createAup4ExportPlan } from '../src/common/editor/aup4-export.js';
import { aup4TrackGainForExport } from '../src/common/editor/aup4-profile-values.js';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { prepareAudacitySerializedDatabase, readAup4SampleBlock, upgradeAudacityProjectDatabase } from '../src/common/editor/aup4-database.js';
import { streamAup4SourceAudio } from '../src/common/editor/aup4-import-audio.ts';
import { readAup4ImportSamples } from '../src/common/editor/aup4-import-sample-reader.ts';
import type { Aup4ImportSourcePlan } from '../src/common/editor/aup4-import-plan.ts';
import { validateAudioEditorProjectV17 } from '../src/common/editor/project-v17-validation.ts';

for (const gain of [1, 100, 257]) for (const planAudio of [false, true]) test(`saved Audacity audio wholly before zero remains in Project Bin (gain ${gain}, streamed ${String(planAudio)})`, async () => {
	const samples = [0.25, -0.5, 0.75, 0];
	const bytes = await createAup3Fixture({ SQL, tracks: [{ name: 'Hidden take', gain, clips: [{ offset: -1, samples }] }] });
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
		assert.deepEqual(decoded.project.tracks[0]?.clipIds, []);
		const portable = createAup4ExportPlan(decoded.project);
		assert.equal(aup4TrackGainForExport(portable.project.tracks[0]), gain);
		assert.ok(portable.compatibilityReport.items.some((item: { code: string }) => item.code === 'PROJECT_BIN_OMITTED'));
		assert.ok(decoded.warnings.some((warning: string) => /before time zero.*Project Bin/u.test(warning)));
		if (planAudio) {
			const source = decoded.sources[0] as Aup4ImportSourcePlan;
			const actual: number[] = [];
			for await (const chunk of streamAup4SourceAudio(source, (block, offset, frames) => readAup4ImportSamples(database, block, offset, frames))) {
				actual.push(...chunk[0]!);
			}
			assert.deepEqual(actual, samples);
		} else {
			const channel = decoded.sources[0]?.channels?.[0];
			assert.ok(channel);
			assert.deepEqual([...channel], samples);
		}
	} finally { database.close(); }
});

for (const gain of [256, 257]) test(`an Audacity fader of ${gain} with a clip crossing zero and another in Project Bin`, async () => {
	const sampleRate = 48_000;
	const samples = [0.125, -0.25, 0.375, -0.5];
	const bytes = await createAup3Fixture({ SQL, sampleRate, tracks: [{ name: 'Two takes', gain,
		clips: [{ offset: -1, samples }, { offset: -2 / sampleRate, samples }] }] });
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
		for (const source of sources) assert.deepEqual(source.channels, [Float32Array.from(samples)]);
		const portable = createAup4ExportPlan(project);
		assert.equal(aup4TrackGainForExport(portable.project.tracks[0]), 256);
		assert.deepEqual([portable.project.clips[0].timelineStartFrame, portable.project.clips[0].durationFrames], [0, 2]);
		assert.ok(portable.compatibilityReport.items.some((item: { code: string }) => item.code === 'PROJECT_BIN_OMITTED'));
	} finally { database.close(); }
});
