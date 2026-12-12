/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { importVideoCaptionTrackV1 } from '../src/common/editor/video-caption-track-v27.ts';

test('SubRip positioning extensions retain cue timing and text in the styled caption importer', () => {
	const result = importVideoCaptionTrackV1([
		'1', '00:00:00,250 --> 00:00:01,750 X1:40 X2:600 Y1:20 Y2:60', '<i>Positioned dialogue</i>', '',
		'2', '00:00:02,000 --> 00:00:03,000', 'Ordinary dialogue', '',
	].join('\n'), { format: 'srt', sampleRate: 48_000, trackId: 'captions', trackName: 'Dialogue', sequenceId: 'main', language: 'en' });
	assert.deepEqual(result.track.cues.map(({ startFrame, endFrame, text }) => [startFrame, endFrame, text]), [
		[12_000, 84_000, 'Positioned dialogue'], [96_000, 144_000, 'Ordinary dialogue'],
	]);
	assert.equal(result.track.styles[0]?.fontStyle, 'italic');
	assert.deepEqual(result.losses.filter(({ code }) => code === 'region-omitted').map(({ details }) => details.source),
		['X1:40 X2:600 Y1:20 Y2:60']);
});
