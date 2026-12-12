/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTimelineInterchange } from '../src/common/editor/timeline-interchange-import.ts';
import { buildTimelineInterchangeProject } from '../src/common/editor/timeline-interchange-project.ts';

function timeline(resources: string, story: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
	<resources>${resources}</resources>
	<library><event name="Event"><project name="Selects">
		<sequence format="r1"><spine>${story}</spine></sequence>
	</project></event></library>
</fcpxml>`;
}

test('FCPXML accepts Apple predefined formats and keeps independent native source and sequence rates', () => {
	const text = timeline(`<format id="r1" name="FFVideoFormat1080p25"/>
		<format id="r2" name="FFVideoFormat1080p5994"/>
		<asset id="r3" name="Camera.mov" format="r2" hasVideo="1" duration="1001/100s">
			<media-rep kind="original-media" src="file:///camera/Camera.mov"/>
		</asset>`, '<asset-clip ref="r3" offset="0s" start="1001/60000s" duration="2s"/>');
	const document = parseTimelineInterchange('Selects.fcpxml', text);
	assert.deepEqual(document.rate, { num: 25, den: 1 });
	assert.deepEqual(document.media[0]?.rate, { num: 60_000, den: 1_001 });
	assert.deepEqual(document.tracks[0]?.clips[0]?.sourceStart, { num: 1_001, den: 60_000 });
	const interlaced = parseTimelineInterchange('Selects.fcpxml', text.replace('FFVideoFormat1080p25', 'FFVideoFormat1080i5994'));
	assert.deepEqual(interlaced.rate, { num: 30_000, den: 1_001 });
	assert.throws(() => parseTimelineInterchange('Selects.fcpxml', text.replace('FFVideoFormat1080p25', 'Custom Portrait')), /format/u);
});

test('an FCPXML connected audio item with no offset uses the primary clip’s zero address', () => {
	const text = timeline(`<format id="r1" frameDuration="1/25s"/>
		<asset id="r2" name="Camera.mov" format="r1" hasVideo="1" duration="5s">
			<media-rep kind="original-media" src="file:///camera/Camera.mov"/>
		</asset>
		<asset id="r3" name="Dialogue.wav" hasAudio="1" duration="5s">
			<media-rep kind="original-media" src="file:///audio/Dialogue.wav"/>
		</asset>`, `<clip name="Picture and sound" offset="3s" start="0s" duration="2s">
			<video ref="r2" duration="2s"/>
			<audio ref="r3" lane="-1" start="1s" duration="1s"/>
		</clip>`);
	const document = parseTimelineInterchange('Selects.fcpxml', text);
	const audio = document.tracks.find(({ kind }) => kind === 'audio')?.clips[0];
	assert.deepEqual(audio?.start, { num: 3, den: 1 });
	assert.deepEqual(audio?.sourceStart, { num: 1, den: 1 });
	assert.deepEqual(document.tracks.find(({ kind }) => kind === 'video')?.clips[0]?.start, { num: 3, den: 1 });
});

test('FCPXML offline media gets coded raster size from a predefined source format name', () => {
	const text = timeline(`<format id="r1" frameDuration="1/25s"/>
		<format id="r2" name="FFVideoFormat3840x2160p2997"/>
		<asset id="r3" name="Camera.mov" format="r2" hasVideo="1" duration="1001/100s">
			<media-rep kind="original-media" src="file:///camera/Camera.mov"/>
		</asset>`, '<asset-clip ref="r3" offset="0s" start="0s" duration="2s"/>');
	for (const [xml, expected] of [
		[text, [3840, 2160]], [text.replace('3840x2160p2997', '720p25'), [1280, 720]],
		[text.replace('name="FFVideoFormat3840x2160p2997"', 'name="FFVideoFormat3840x2160p2997" width="1920" height="1080"'), [1920, 1080]],
	] as const) {
		const document = parseTimelineInterchange('Offline.fcpxml', xml);
		let next = 0;
		const built = buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++next}` });
		const [source] = built.project.sources as readonly Record<string, unknown>[];
		assert.deepEqual([source?.width, source?.height], expected);
	}
});
