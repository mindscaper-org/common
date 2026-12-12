/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { exportVideoCaptionTrackV1, importVideoCaptionTrackV1 } from '../src/common/editor/video-caption-track-v27.ts';

test('IMSC media-relative seconds and milliseconds resolve cue and word samples exactly', () => {
	const options = { format: 'imsc1.1', sampleRate: 44_100, trackId: 'imsc', sequenceId: 'main', trackName: 'Dialogue', language: 'en' } as const;
	const xml = '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" xml:space="preserve" ttp:timeBase="media" '
		+ 'ttp:contentProfiles="http://www.w3.org/ns/ttml/profile/imsc1.1/text"><body><div>'
		+ '<p xml:id="first" begin="1250ms" end="2.5s"><span begin="250ms" end="0.5s">Welcome</span></p>'
		+ '<p xml:id="second" begin="0.05m" end="00:00:04.000">Next</p></div></body></tt>';
	const { track, losses } = importVideoCaptionTrackV1(xml, options);
	assert.deepEqual(track.cues.map(({ startFrame, endFrame }) => [startFrame, endFrame]), [[55_125, 110_250], [132_300, 176_400]]);
	assert.deepEqual(track.cues[0]?.words, [{ text: 'Welcome', startFrame: 66_150, endFrame: 77_175 }]);
	assert.equal(losses.some(({ code }) => code === 'timing-quantized'), false);
	const exported = exportVideoCaptionTrackV1(track, options);
	assert.deepEqual(importVideoCaptionTrackV1(exported.text, options).track.cues, track.cues);
});
