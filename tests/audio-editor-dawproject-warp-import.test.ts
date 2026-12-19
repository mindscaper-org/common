/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { readClipLoop } from '../src/common/editor/audio-clip-loop.ts';
import { normalizeAudioWarpRuntimeInputs } from '../src/common/editor/audio-warp-runtime-authority.ts';
import { parseDawprojectDocument } from '../src/common/editor/dawproject-import.ts';
import { buildDawprojectProject } from '../src/common/editor/dawproject-import-project.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { rationalToNumber } from '../src/common/editor/dawproject-format.ts';

function importWarp({ time = 0, sourceFrames = 88_200, points = [[0, 0], [.5, .25], [2, 2]], loop = '' }: {
	time?: number; sourceFrames?: number; points?: readonly (readonly number[])[]; loop?: string;
} = {}) {
	const xml = `<Project><Structure><Track id="voice" contentType="audio"/></Structure>
		<Arrangement><Lanes timeUnit="seconds" track="voice"><Clips>
		<Clip time="${time}" duration="2" contentTimeUnit="seconds" ${loop}><Warps timeUnit="seconds" contentTimeUnit="seconds">
		<Audio timeUnit="seconds" channels="1" sampleRate="44100" duration="${sourceFrames / 44_100}">
		<File path="audio/voice.wav"/></Audio>${points.map(([outer, source]) => `<Warp time="${outer}" contentTime="${source}"/>`).join('')}
		</Warps></Clip></Clips></Lanes></Arrangement></Project>`;
	let id = 0;
	const plan = buildDawprojectProject(parseDawprojectDocument(xml), {
		sampleRate: 48_000,
		media: new Map([['audio/voice.wav', { frameCount: sourceFrames, sampleRate: 44_100, channelCount: 1 }]]),
		createStableId: prefix => `${prefix}-${++id}`,
	});
	const project = createCurrentAudioEditorProject(plan.project);
	const clip = project.clips[0];
	assert.ok(clip && clip.kind === 'audio');
	const { timelineStartFrame, durationFrames } = clip;
	assert.ok(typeof timelineStartFrame === 'number' && typeof durationFrames === 'number');
	return { project, clip: { ...clip, timelineStartFrame, durationFrames }, report: plan.report };
}

test('DAWproject retains an interior audio warp anchor in the native source and programme clocks', () => {
	const { project, clip, report } = importWarp();
	const { map } = normalizeAudioWarpRuntimeInputs(project, clip);
	assert.deepEqual(map.points.map(point => [rationalToNumber(point.outer), rationalToNumber(point.source)]),
		[[0, 0], [24_000, 11_025], [96_000, 88_200]]);
	assert.ok(!report.items.some(item => item.code === 'dawproject.warp-points-converted'));
});

test('DAWproject trims a warped clip at the true EOF crossing and keeps earlier anchors', () => {
	const { project, clip } = importWarp({ sourceFrames: 44_100 });
	const { map } = normalizeAudioWarpRuntimeInputs(project, clip);
	assert.equal(clip.durationFrames, 54_857);
	assert.equal(clip.sourceDurationFrames, 44_100);
	assert.deepEqual(map.points.map(point => [rationalToNumber(point.outer), rationalToNumber(point.source)]),
		[[0, 0], [24_000, 11_025], [54_857, 44_100]]);
});

test('DAWproject crops a warped clip at programme origin using the authored interpolation', () => {
	const { project, clip } = importWarp({ time: -.25 });
	const { map } = normalizeAudioWarpRuntimeInputs(project, clip);
	assert.equal(clip.timelineStartFrame, 0);
	assert.deepEqual(map.points.map(point => [rationalToNumber(point.outer), rationalToNumber(point.source)]),
		[[0, 5_513], [12_000, 11_025], [84_000, 88_200]]);
});

test('DAWproject does not construct an invalid native map from a source-direction reversal', () => {
	const { clip, report } = importWarp({ points: [[0, 0], [.5, 1], [1, .5], [2, 2]] });
	assert.equal(clip.warpMap, null);
	assert.ok(report.items.some(item => item.code === 'dawproject.warp-points-converted'));
});

test('DAWproject reopens a constant-stretch phased loop in both clocks', () => {
	const { clip, report } = importWarp({ points: [[0, .5], [1.5, 1.25]],
		loop: 'loopStart="0" loopEnd="1.5" playStart=".25"' });
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames, clip.speedRatio],
		[0, 96_000, 22_050, 33_075, .5]);
	assert.deepEqual(readClipLoop(clip), { periodFrames: 72_000, offsetFrames: 12_000 });
	assert.ok(!report.items.some(item => item.code === 'dawproject.clip-loops-converted'));
});

test('DAWproject keeps the first warped pass when a local warp cannot be represented by one native loop', () => {
	const { project, clip, report } = importWarp({ loop: 'loopStart="0" loopEnd="1.5"' });
	assert.equal(clip.durationFrames, 72_000);
	assert.equal(readClipLoop(clip), null);
	assert.deepEqual(normalizeAudioWarpRuntimeInputs(project, clip).map.points.map(point => rationalToNumber(point.outer)), [0, 24_000, 72_000]);
	assert.ok(report.items.some(item => item.code === 'dawproject.clip-loops-converted'));
});

test('DAWproject retains playable audio when the declared loop period exceeds physical source EOF', () => {
	const { clip, report } = importWarp({ sourceFrames: 44_100, points: [[0, .5], [1.5, 1.25]],
		loop: 'loopStart="0" loopEnd="1.5"' });
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames],
		[0, 48_000, 22_050, 22_050]);
	assert.equal(readClipLoop(clip), null);
	assert.ok(report.items.some(item => item.code === 'dawproject.clip-loops-converted'));
});
