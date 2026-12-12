/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEdlTimeline } from '../src/common/editor/timeline-interchange-edl-import.ts';

const rate = { num: 25, den: 1 };

test('a standard paired CMX dissolve retains both conform cuts and their distinct locators', () => {
	// Pair layout emitted by the pinned OpenTimelineIO CMX3600 writer.
	const list = `TITLE: Dissolve conform
001  outside  V     C        00:00:03:15 00:00:05:15 00:00:00:00 00:00:02:00
* FROM CLIP NAME: Exterior
* FROM CLIP: file:///shots/outside.mov
002  outside  V     C        00:00:05:15 00:00:05:15 00:00:02:00 00:00:02:00
002  inside   V     D 010    00:00:04:20 00:00:06:20 00:00:02:00 00:00:04:00
* FROM CLIP NAME: Exterior
* FROM CLIP: file:///shots/outside.mov
* TO CLIP NAME: Interior
* TO CLIP: file:///shots/inside.mov
`;
	const document = parseEdlTimeline(list, rate);
	assert.deepEqual(document.media.map(media => media.path), ['file:///shots/outside.mov', 'file:///shots/inside.mov']);
	assert.deepEqual(document.tracks[0]?.clips.map(({ name, start, duration, sourceStart }) => ({ name, start, duration, sourceStart })), [
		{ name: 'Exterior', start: { num: 0, den: 1 }, duration: { num: 2, den: 1 }, sourceStart: { num: 18, den: 5 } },
		{ name: 'Interior', start: { num: 2, den: 1 }, duration: { num: 2, den: 1 }, sourceStart: { num: 24, den: 5 } },
	]);
	assert.equal(document.issues.filter(({ code }) => code === 'edl.transition-omitted').length, 1);
	assert.throws(() => parseEdlTimeline(list.replace(/^002\s+inside.*\n/mu, ''), rate), /positive ranges/iu);
});

test('reserved CMX generator reels create timeline space without offline file references', () => {
	const document = parseEdlTimeline(`TITLE: Leaders
001 BLACK V C 00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00
002 BARS V C 00:00:00:00 00:00:01:00 00:00:01:00 00:00:02:00
003 REEL V C 00:00:01:00 00:00:02:00 00:00:02:00 00:00:03:00
`, rate);
	assert.deepEqual(document.media.map(media => media.path), ['REEL']);
	assert.deepEqual(document.tracks[0]?.clips.map(clip => clip.start), [{ num: 2, den: 1 }]);
	assert.ok(document.issues.some(({ code }) => code === 'edl.generator-omitted'));
});
