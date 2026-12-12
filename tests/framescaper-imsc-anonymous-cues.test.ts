/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { exportVideoCaptionTrackV1, importVideoCaptionTrackV1 } from '../src/common/editor/video-caption-track-v27.ts';

test('IMSC assigns stable IDs to ordinary anonymous cues without shadowing later authored IDs', () => {
	const options = { format: 'imsc1.1', sampleRate: 48_000, trackId: 'imsc', sequenceId: 'main', trackName: 'Dialogue', language: 'en' } as const;
	const xml = '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" xml:space="preserve" ttp:timeBase="media" '
		+ 'ttp:contentProfiles="http://www.w3.org/ns/ttml/profile/imsc1.1/text"><body><div>'
		+ '<p begin="00:00:00" end="00:00:01"><span begin="00:00:00.25" end="00:00:00.5">Intro</span></p>'
		+ '<p xml:id="cue-1" begin="00:00:01" end="00:00:02">Authored ID</p>'
		+ '<p begin="00:00:02" end="00:00:03">Outro</p></div></body></tt>';
	const imported = importVideoCaptionTrackV1(xml, options);
	assert.deepEqual(imported.track.cues.map(({ id, text }) => [id, text]), [['cue-2', 'Intro'], ['cue-1', 'Authored ID'], ['cue-3', 'Outro']]);
	assert.deepEqual(imported.track.cues[0]?.words, [{ text: 'Intro', startFrame: 12000, endFrame: 24000 }]);
	const exported = exportVideoCaptionTrackV1(imported.track, options);
	assert.deepEqual(importVideoCaptionTrackV1(exported.text, options).track.cues, imported.track.cues);
});
