/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareRangeReplacementCommand, replaceRange } from '../src/common/editor/commands/range-runtime.js';
import { commandFixture } from './helpers/round3-command-fixtures.ts';

test('Nyquist range replacement retains the clip boundaries inside changed-length output', () => {
	const project = commandFixture(4);
	const source = { id: 'output', storageKey: 'output', frameCount: 225, channelCount: 1 };
	let nextId = 0;
	const command = prepareRangeReplacementCommand(project, {
		startFrame: 0, endFrame: 212, trackId: 'track-0', source, preserveClipBoundaries: true,
	}, (prefix = 'clip') => prefix + '-result-' + String(++nextId));
	replaceRange(project, command);
	assert.deepEqual(project.clips.filter(clip => clip.sourceId === source.id).map(clip => [
		clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames,
	]), [[0, 0, 20], [20, 20, 80], [100, 100, 20], [120, 120, 80], [200, 200, 25]]);
	assert.equal(project.clips.find(clip => clip.id === 'clip-3')?.timelineStartFrame, 313);
});
