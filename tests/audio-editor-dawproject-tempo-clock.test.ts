/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDawprojectDocument } from '../src/common/editor/dawproject-import.ts';
import { buildDawprojectProject } from '../src/common/editor/dawproject-import-project.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { beatToSampleFrame } from '../src/common/editor/timeline-time.ts';
import { evaluateAutomationLaneAtFrameV21 } from '../src/common/editor/automation-lane-v21.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;

function importTempo({ unit = 'beats', points, beat, tempo = 60, markerBeat = beat,
	markerSecond = null, automationEnd = beat + 1 }: {
	unit?: 'seconds' | 'beats'; points: string; beat: number; tempo?: number; markerBeat?: number;
	markerSecond?: number | null; automationEnd?: number;
}) {
	const xml = `<Project version="1.0"><Transport><Tempo unit="bpm" value="${tempo}" id="tempo"/>
		<TimeSignature numerator="4" denominator="4" id="meter"/></Transport>
		<Structure><Track id="voice" name="Voice" contentType="audio"><Channel role="regular">
		<Volume id="fader" unit="linear" value="1"/></Channel></Track></Structure>
		<Arrangement><Lanes timeUnit="beats" track="voice"><Clips>
		<Clip time="${beat}" duration="1" contentTimeUnit="seconds"><Audio timeUnit="seconds" duration="8">
		<File path="voice.wav"/></Audio></Clip></Clips>
		<Points unit="linear"><Target parameter="fader"/><RealPoint time="0" value="0" interpolation="linear"/>
		<RealPoint time="${automationEnd}" value="1"/></Points></Lanes>
		<Markers timeUnit="${markerSecond === null ? 'beats' : 'seconds'}"><Marker time="${markerSecond ?? markerBeat}" name="Cue"/></Markers>
		<TempoAutomation timeUnit="${unit}" unit="bpm"><Target parameter="tempo"/>${points}</TempoAutomation>
		<TimeSignatureAutomation timeUnit="seconds"><Target parameter="meter"/>
		<TimeSignaturePoint time="2" numerator="3" denominator="4"/></TimeSignatureAutomation></Arrangement></Project>`;
	let id = 0;
	const plan = buildDawprojectProject(parseDawprojectDocument(xml), { sampleRate,
		createStableId: prefix => `${prefix}-${++id}`, media: new Map([['voice.wav', { sampleRate, channelCount: 1, frameCount: 8 * sampleRate }]]) });
	return { project: createCurrentAudioEditorProject(plan.project), report: plan.report, lanes: plan.routingContext.automationLanes };
}

function markerFrame(project: ReturnType<typeof createCurrentAudioEditorProject>): number {
	const marker = project.timelineAnnotations[0];
	assert.ok(marker?.kind === 'marker' && marker.anchor === 'sample');
	return marker.positionFrame;
}

test('DAWproject integrates seconds-based tempo steps and retains authored seconds', () => {
	const { project, report } = importTempo({ tempo: 120, unit: 'seconds', beat: 5, markerSecond: 2,
		points: '<RealPoint time="0" value="120"/><RealPoint time="2" value="60"/>' });
	assert.equal(project.clips[0]?.timelineStartFrame, 144_000);
	assert.equal(project.clips[0]?.durationFrames, 48_000);
	assert.equal(markerFrame(project), 96_000);
	assert.deepEqual(project.signatureMap.events, [
		{ id: 'signature-1', bar: 0, numerator: 4, denominator: 4 },
		{ id: 'signature-2', bar: 1, numerator: 3, denominator: 4 },
	]);
	assert.equal(beatToSampleFrame(4, project.tempoMap, sampleRate), 96_000);
	assert.ok(!report.items.some(item => item.code === 'dawproject.tempo-automation-omitted'));
});

for (const [from, to] of [[60, 120], [120, 60]] as const) test(`DAWproject beat-linear tempo ${from} to ${to} places cuts, markers and automation on its native clock`, () => {
	const { project, report, lanes } = importTempo({ tempo: from, beat: 2, markerBeat: 4, automationEnd: 4,
		points: `<RealPoint time="0" value="${from}" interpolation="linear"/><RealPoint time="4" value="${to}"/>` });
	const secondsAt = (beat: number) => 240 / (to - from) * Math.log((from + (to - from) * beat / 4) / from);
	const frameAt = (beat: number) => Math.round(secondsAt(beat) * sampleRate);
	assert.equal(project.clips[0]?.timelineStartFrame, frameAt(2));
	assert.equal(project.clips[0]?.durationFrames, frameAt(3) - frameAt(2));
	assert.equal(markerFrame(project), frameAt(4));
	assert.equal(project.tempoMap.mode, 'sampleLocked');
	assert.ok(project.tempoMap.events.length > 2);
	assert.equal(beatToSampleFrame(4, project.tempoMap, sampleRate), frameAt(4));
	const lane = lanes?.[0]; assert.ok(lane);
	assert.ok(Math.abs(evaluateAutomationLaneAtFrameV21(lane, frameAt(2), { sampleRate }) - .5) < .001);
	assert.ok(report.items.some(item => item.code === 'dawproject.tempo-ramps-converted'));
});

test('DAWproject inverts a seconds-linear tempo ramp when placing beat-authored edits', () => {
	const { project } = importTempo({ unit: 'seconds', beat: 2, markerBeat: 6,
		points: '<RealPoint time="0" value="60" interpolation="linear"/><RealPoint time="4" value="120"/>' });
	assert.equal(project.clips[0]?.timelineStartFrame, Math.round((Math.sqrt(32) - 4) * sampleRate));
	assert.equal(markerFrame(project), 192_000);
	assert.equal(beatToSampleFrame(6, project.tempoMap, sampleRate), 192_000);
});

test('a preroll tempo ramp retains the transport origin and continues on its authored slope', () => {
	const { project } = importTempo({ tempo: 90, beat: 1, markerBeat: 2,
		points: '<RealPoint time="-2" value="60" interpolation="linear"/><RealPoint time="2" value="120"/>' });
	assert.equal(project.clips[0]?.timelineStartFrame, Math.round(4 * Math.log(105 / 90) * sampleRate));
	assert.equal(markerFrame(project), Math.round(4 * Math.log(120 / 90) * sampleRate));
});

test('DAWproject continues exact edit placement when its tempo curve exceeds the editable grid limit', () => {
	const points = createFixtureArray(4_100, (beat) => `<RealPoint time="${beat}" value="${beat % 2 ? 120 : 60}"/>`).join('');
	const { project, report } = importTempo({ points, beat: 4_100, automationEnd: 1 });
	assert.equal(project.clips[0]?.timelineStartFrame, 3_075 * sampleRate);
	assert.equal(markerFrame(project), 3_075 * sampleRate);
	assert.ok(project.tempoMap.events.length <= 4_096);
	assert.ok(report.items.some(item => item.code === 'dawproject.tempo-grid-converted'));
});

test('DAWproject keeps valid tempo changes near a malformed point', () => {
	const { project, report } = importTempo({ unit: 'seconds', beat: 5, tempo: 120,
		points: '<RealPoint time="0" value="120"/><RealPoint time="broken" value="24"/><RealPoint time="2" value="60"/>' });
	assert.equal(project.clips[0]?.timelineStartFrame, 144_000);
	assert.ok(report.items.some(item => item.code === 'dawproject.tempo-points-omitted' && item.data.points === 1));
});
