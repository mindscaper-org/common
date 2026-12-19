/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createOtioExport } from '../src/common/editor/otio-export.ts';
import { parseTimelineInterchange } from '../src/common/editor/timeline-interchange-import.ts';
import { buildTimelineInterchangeProject } from '../src/common/editor/timeline-interchange-project.ts';

const time = (value: number) => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate: 25 });
const range = { OTIO_SCHEMA: 'TimeRange.1', start_time: time(0), duration: time(25) };

function timeline(...clips: readonly { readonly name: string; readonly mediaReference: Readonly<Record<string, unknown>> }[]) {
	return parseTimelineInterchange('Selects.otio', JSON.stringify({
		OTIO_SCHEMA: 'Timeline.1', global_start_time: time(0), tracks: { OTIO_SCHEMA: 'Stack.1', children: [
			{ OTIO_SCHEMA: 'Track.1', kind: 'Video', children: clips.map(({ name, mediaReference }) => ({
				OTIO_SCHEMA: 'Clip.1', name, media_reference: mediaReference, source_range: range,
			})) },
		] },
	}));
}

test('ordinary pathless OTIO placeholders keep the identity and name of each distinct missing cut', () => {
	const missing = { OTIO_SCHEMA: 'MissingReference.1', name: '' };
	const document = timeline({ name: 'Exterior', mediaReference: missing }, { name: 'Interior', mediaReference: missing });
	assert.deepEqual(document.media.map(({ name }) => name), ['Exterior', 'Interior']);
	assert.ok(document.media.every(({ noAuthoredLocator }) => noAuthoredLocator));
	let ordinal = 0;
	const { project } = buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++ordinal}` });
	const [outside, inside] = project.clips as ReadonlyArray<{ sourceId: string }>;
	assert.ok(outside && inside);
	assert.notEqual(outside.sourceId, inside.sourceId);
});

test('a known common source ID still joins missing OTIO clips in this editor’s files', () => {
	const result = createOtioExport({ sequenceRate: { num: 25, den: 1 }, project: { sampleRate: 48_000,
		tracks: [{ id: 'picture', type: 'video', clipIds: ['one', 'two'] }],
		clips: ['one', 'two'].map((id, index) => ({ id, kind: 'video', sourceId: 'camera.mov', timelineStartFrame: index * 48_000,
			durationFrames: 48_000, sourceStartFrame: 0 })),
	} });
	const document = parseTimelineInterchange(result.fileName, result.text);
	assert.equal(document.media.length, 1);
	assert.equal(document.media[0]?.name, 'camera.mov');
	assert.equal(document.media[0]?.noAuthoredLocator, true);
	assert.deepEqual(document.media[0]?.aliases, []);
	const [first, second] = document.tracks[0]?.clips ?? [];
	assert.ok(first && second);
	assert.equal(first.mediaId, second.mediaId);
});

test('OTIO color bars keep their timing as a reported gap without inventing offline media', () => {
	const document = timeline({ name: 'Bars', mediaReference: {
		OTIO_SCHEMA: 'GeneratorReference.1', generator_kind: 'SMPTEBars', available_range: range,
	} }, { name: 'Interview', mediaReference: { OTIO_SCHEMA: 'ExternalReference.1', target_url: 'file:///camera/Camera.mov' } });
	assert.deepEqual(document.media.map(({ path }) => path), ['file:///camera/Camera.mov']);
	assert.deepEqual(document.tracks[0]?.clips.map(({ start }) => start), [{ num: 1, den: 1 }]);
	assert.ok(document.issues.some(({ code, data }) => code === 'otio.generator-omitted' && data.generatorKind === 'SMPTEBars'));
});
