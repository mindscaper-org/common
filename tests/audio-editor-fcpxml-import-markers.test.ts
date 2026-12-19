/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFcpxmlTimeline } from '../src/common/editor/timeline-interchange-fcpxml-import.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

function timeline(items: string) {
	return `<?xml version="1.0" encoding="UTF-8"?>
	<!DOCTYPE fcpxml>
	<fcpxml version="1.10">
	<resources>
		<format id="format" frameDuration="1/25s" width="1920" height="1080"/>
		<asset id="source" name="Dialogue" start="200s" duration="8s" hasAudio="1" audioSources="1" audioChannels="1" audioRate="48000">
			<media-rep kind="original-media" src="file:///dialogue.wav"/>
		</asset>
	</resources>
	<library><event name="Event"><project name="Marked edit">
		<sequence format="format" duration="7s" tcStart="3600s" audioRate="48k"><spine>${items}</spine></sequence>
	</project></event></library></fcpxml>`;
}

const markedTrim = timeline(`
	<gap offset="3600s" duration="4s"/>
	<clip offset="3604s" start="101s" duration="3s">
		<audio ref="source" offset="100s" start="201s" duration="5s">
			<marker start="201s" value="Trimmed head"/>
			<marker start="202s" value="First audible sample"/>
			<chapter-marker start="405/2s" duration="1/25s" value="Chapter &amp; title" posterOffset="204s"/>
			<marker start="205s" value="Exclusive out"/>
		</audio>
		<marker start="102s" value="Container note"/>
	</clip>`);

test('FCPXML File Import projects a marker and chapter from the visible nested source clock', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const { controller } = await controllerSession(context, { engine: native.createEngine(), engineFactory: native.createEngine });
	const wav = encodeWav([new Float32Array(8 * 48000)], { sampleRate: 48000, float: true });
	await controller.actions.project.importFiles([
		new File([markedTrim], 'Marked-edit.fcpxml', { type: 'application/xml' }),
		new File([Uint8Array.from(wav)], 'dialogue.wav', { type: 'audio/wav' }),
	]);
	const project = controller.project!;
	assert.partialDeepStrictEqual(project.clips, [{ timelineStartFrame: 192000, sourceStartFrame: 96000, durationFrames: 144000 }]);
	const annotations = project.timelineAnnotations.map(annotation => {
		assert.ok(annotation.anchor === 'sample');
		return annotation.kind === 'marker'
			? { kind: annotation.kind, name: annotation.name, frame: annotation.positionFrame }
			: { kind: annotation.kind, name: annotation.name, frame: annotation.startFrame, endFrame: annotation.endFrame };
	});
	assert.deepEqual(annotations.sort((a, b) => a.frame - b.frame), [
		{ kind: 'marker', name: 'First audible sample', frame: 192000 },
		{ kind: 'region', name: 'Chapter & title', frame: 216000, endFrame: 217920 },
		{ kind: 'marker', name: 'Container note', frame: 240000 },
	]);
	const issues = parseFcpxmlTimeline(markedTrim).issues;
	assert.equal(issues.some(issue => issue.code === 'fcpxml.effect-omitted'), false);
	assert.equal(issues.find(issue => issue.code === 'fcpxml.markers-omitted')?.data.count, 2);
	assert.equal(issues.some(issue => issue.code === 'fcpxml.marker-metadata-omitted'), true);
});

test('FCPXML reports markers with unsupported clocks or invalid times without losing valid siblings', () => {
	const result = parseFcpxmlTimeline(timeline(`
		<asset-clip ref="source" offset="3600s" start="200s" duration="2s">
			<timeMap><timept time="200s" value="200s" interp="smooth2"/><timept time="202s" value="201s" interp="smooth2"/></timeMap>
			<marker start="201s" value="Retimed"/>
		</asset-clip>
		<asset-clip ref="source" offset="3602s" start="200s" duration="5s">
			<marker start="7/0s" value="Invalid"/>
			<marker start="401/2s" value="Valid"/>
		</asset-clip>`));
	assert.deepEqual(result.markers, [{ name: 'Valid', frame: 120000 }]);
	assert.equal(result.issues.some(issue => issue.code === 'fcpxml.time-map-omitted'), true);
	assert.equal(result.issues.find(issue => issue.code === 'fcpxml.markers-omitted')?.data.count, 2);
	assert.equal(result.issues.some(issue => issue.code === 'fcpxml.effect-omitted'), false);
});
