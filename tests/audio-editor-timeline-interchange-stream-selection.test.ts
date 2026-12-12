/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEdlTimeline } from '../src/common/editor/timeline-interchange-edl-import.ts';
import { parseFcpxmlTimeline } from '../src/common/editor/timeline-interchange-fcpxml-import.ts';
import { TIMELINE_INTERCHANGE_MAXIMUM_ITEMS } from '../src/common/editor/timeline-interchange-types.ts';

function fcpxml(story: string): string {
	return '<fcpxml><resources><format id="f" frameDuration="1/25s"/>'
		+ '<asset id="camera" src="camera.mov" hasVideo="1" hasAudio="0"/>'
		+ '<asset id="unknown" src="unknown.mov"/></resources>'
		+ `<project><sequence format="f"><spine>${story}</spine></sequence></project></fcpxml>`;
}

test('FCPXML does not substitute video when its chosen audio stream is absent', () => {
	const timeline = parseFcpxmlTimeline(fcpxml(
		'<asset-clip ref="camera" srcEnable="audio" duration="1s"/>'
		+ '<asset-clip ref="camera" srcEnable="video" duration="1s"/>',
	));
	assert.deepEqual(timeline.tracks.map(({ kind, clips }) => [kind, clips.map(clip => clip.start)]), [
		['video', [{ num: 1, den: 1 }]],
	]);
	assert.ok(timeline.issues.some(issue => issue.code === 'fcpxml.source-stream-omitted'));
});

test('FCPXML uses an audio-only clip selection to resolve unspecified asset topology', () => {
	const timeline = parseFcpxmlTimeline(fcpxml('<asset-clip ref="unknown" srcEnable="audio" duration="1s"/>'));
	assert.deepEqual(timeline.tracks.map(track => track.kind), ['audio']);
});

test('FCPXML reports trailing disabled timeline space without an explicit sequence duration', () => {
	const timeline = parseFcpxmlTimeline(fcpxml(
		'<asset-clip ref="camera" duration="1s"/><asset-clip ref="camera" enabled="0" duration="2s"/>',
	));
	assert.ok(timeline.issues.some(issue => issue.code === 'fcpxml.sequence-tail-omitted'));
});

test('CMX3600 accounts for both streams of A/V records at its expanded item limit', () => {
	const timing = 'C 00:00:00:00 00:00:00:01 00:00:00:00 00:00:00:01\n';
	const combined = `001 CAM AV ${timing}`;
	const video = `002 CAM V ${timing}`;
	const text = combined.repeat(Math.floor((TIMELINE_INTERCHANGE_MAXIMUM_ITEMS - 1) / 2)) + video + combined;
	assert.throws(() => parseEdlTimeline(text), /EDL event limit exceeded/u);
});
