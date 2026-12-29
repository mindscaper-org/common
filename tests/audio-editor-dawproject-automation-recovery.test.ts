/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateAutomationLaneAtFrameV21, type AutomationLaneV21 } from '../src/common/editor/automation-lane-v21.ts';
import { parseDawprojectDocument } from '../src/common/editor/dawproject-import.ts';
import { buildDawprojectProject } from '../src/common/editor/dawproject-import-project.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;

function automation(timelines: string) {
	const xml = `<Project><Structure><Track id="voice" contentType="audio"><Channel id="input" role="regular">
		<Volume id="fader" value="0.5" unit="linear"/></Channel></Track></Structure>
		<Arrangement><Lanes timeUnit="seconds" track="voice">${timelines}</Lanes></Arrangement></Project>`;
	let ordinal = 0;
	const plan = buildDawprojectProject(parseDawprojectDocument(xml), { sampleRate, media: new Map(),
		createStableId: prefix => `${prefix}-${++ordinal}` });
	const tracks = plan.project.tracks as readonly { gain: number; envelope: readonly { frame: number; value: number }[] }[];
	return { lane: (plan.project.automationLanes as readonly AutomationLaneV21[])[0], legacy: tracks[0]!, report: plan.report };
}

function points(unit: string, events: string): string {
	return `<Points unit="${unit}"><Target parameter="fader"/>${events}</Points>`;
}

test('DAWproject combines disjoint timelines for one fader and holds between them', () => {
	const { lane, legacy, report } = automation(points('percent', '<RealPoint time="2" value="75"/><RealPoint time="3" value="100"/>')
		+ points('linear', '<RealPoint time="0" value=".25"/><RealPoint time="1" value=".5" interpolation="linear"/>'));
	assert.ok(lane);
	assert.deepEqual(lane.points.map(point => [point.position, point.value]), [[0, .25], [48_000, .5], [96_000, .75], [144_000, 1]]);
	assert.equal(evaluateAutomationLaneAtFrameV21(lane, 72_000, { sampleRate }), .5);
	assert.deepEqual(legacy.envelope.map(point => [point.frame, point.value]), [[0, .25], [47_999, .25], [48_000, .5], [95_999, .5], [96_000, .75], [143_999, .75], [144_000, 1]]);
	assert.ok(!report.items.some(item => item.code === 'dawproject.automation-replaced'));
});

test('DAWproject exact dB silence preserves the unit of other ramps in the editable lane and fallback envelope', () => {
	const { lane, legacy, report } = automation(points('decibel', '<RealPoint time="0" value="-INF" interpolation="linear"/><RealPoint time="1" value="-24" interpolation="linear"/><RealPoint time="2" value="0"/>'));
	assert.ok(lane);
	assert.equal(evaluateAutomationLaneAtFrameV21(lane, 0, { sampleRate }), 0);
	assert.equal(evaluateAutomationLaneAtFrameV21(lane, 24_000, { sampleRate }), 0.5 * 10 ** (-24 / 20));
	assert.ok(Math.abs(evaluateAutomationLaneAtFrameV21(lane, 72_000, { sampleRate })! - 10 ** (-12 / 20)) < 1e-5);
	assert.equal(legacy.envelope[0]?.value, 0);
	assert.ok(Math.abs(legacy.envelope.find(point => point.frame === 72_000)!.value - 10 ** (-12 / 20)) < 1e-5);
	assert.ok(report.items.some(item => item.code === 'dawproject.automation-infinity-converted'));
});

test('DAWproject keeps independent curves beside overlapping fader timelines', () => {
	const { lane, report } = automation(points('linear', '<RealPoint time="0" value=".125"/><RealPoint time="1" value=".25"/>')
		+ points('linear', '<RealPoint time="3" value=".375"/><RealPoint time="5" value=".5"/>')
		+ points('linear', '<RealPoint time="4" value=".625"/><RealPoint time="6" value=".75"/>'));
	assert.deepEqual(lane?.points.map(point => [point.position, point.value]), [[0, .125], [48_000, .25], [192_000, .625], [288_000, .75]]);
	assert.equal(report.items.filter(item => item.code === 'dawproject.automation-replaced').length, 1);
});

test('DAWproject retains the saved static fader when its automation exceeds the editable capacity', () => {
	const original = createFixtureArray(4200, (index) => `<RealPoint time="${index / 1000}" value="${index % 2 ? '.25' : '.75'}"/>`).join('');
	const { lane, legacy, report } = automation(points('linear', original));
	assert.equal(lane, undefined);
	assert.equal(legacy.gain, .5);
	assert.deepEqual(legacy.envelope, []);
	assert.equal(report.items.filter(item => item.code === 'dawproject.automation-capacity-omitted').length, 1);
});
