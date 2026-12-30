import assert from 'node:assert/strict';
import test from 'node:test';

import {
	mediaTrackBlockBounds,
	mediaTrackBlockDestination,
} from '../src/common/editor/ui/timeline-track-block-geometry.ts';

const tracks = [
	{ id: 'intro' },
	{ id: 'video', laneGroupId: 'av-1' },
	{ id: 'audio', laneGroupId: 'av-1' },
	{ id: 'music' },
];

test('track-block bounds keep linked media lanes together', () => {
	for (const [input, expected, expected2] of [
		['intro', 0, 0],
		['video', 1, 2],
		['audio', 1, 2],
	] as const) {
		assert.deepEqual(mediaTrackBlockBounds(tracks, input), { start: expected, end: expected2 });
	}
	assert.deepEqual(mediaTrackBlockBounds(tracks, 'missing'), null);
});

test('track-block destinations preserve the existing top/up/down/bottom geometry', () => {
	for (const [input, expected] of [
		['top', 0],
		['up', 0],
		['down', 3],
		['bottom', 3],
	] as const) {
		assert.equal(mediaTrackBlockDestination(tracks, 'video', input), expected);
	}
	assert.equal(mediaTrackBlockDestination(tracks, 'missing', 'top'), null);
});
