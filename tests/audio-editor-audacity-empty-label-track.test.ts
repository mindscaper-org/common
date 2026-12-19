/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAup3Database } from '../src/common/editor/aup3-database.ts';
import { decodeAudacityProjectTree } from '../src/common/editor/aup4-conversion.js';
import { validateAudacityProjectDatabase } from '../src/common/editor/aup4-database-validation.js';
import { SQL } from './helpers/aup4-database-harness.js';
import { createAudacityEmptyLabelTrackFixture } from './helpers/audacity-empty-label-track-fixture.ts';

for (const generation of ['aup3', 'aup4'] as const) test(`${generation} keeps an empty label track in place and the selected cue editable`, async () => {
	const database = new SQL.Database(createAudacityEmptyLabelTrackFixture(generation));
	try {
		const validation = generation === 'aup3' ? validateAup3Database(database) : validateAudacityProjectDatabase(database);
		assert.ok(validation.document);
		let nextId = 0;
		const result = await decodeAudacityProjectTree(validation.document.root, async () => null, {
			sourceGeneration: generation,
			idFactory: (prefix: string) => `${prefix}-${++nextId}`,
		});
		const { project } = result;
		assert.deepEqual(project.tracks.map(({ type, name }) => [type, name]), [
			['audio', 'Audio before'], ['label', 'Cues later'], ['audio', 'Audio after'],
		]);
		const empty = project.tracks[1];
		assert.ok(empty?.type === 'label');
		assert.deepEqual(empty.labels, []);
		assert.equal(empty.height, 112);
		assert.deepEqual(project.selection.trackIds, [empty.id]);
		assert.equal(project.timelineAnnotations.length, 1);
		const [cue] = project.timelineAnnotations;
		assert.partialDeepStrictEqual(cue, { kind: 'marker', anchor: 'sample', positionFrame: 24_000, name: 'Imported cue' });
		assert.deepEqual(project.selection.annotationIds, [cue?.id]);
		assert.equal(result.compatibilityReport.items.some((item: Readonly<{ code: string }>) => item.code === 'AUDACITY_EMPTY_LABEL_TRACK_OMITTED'), false);
	} finally {
		database.close();
	}
});
