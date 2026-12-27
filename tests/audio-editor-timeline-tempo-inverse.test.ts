/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createSampleFrameBeatProjector, deriveSampleLockedTempoEventBeats, sampleFrameRangeToBeats, sampleFrameToBeat } from '../src/common/editor/timeline-tempo-inverse.ts';
import { beatToSampleFrame, type HoldTempoMap, type SampleFrame } from '../src/common/editor/timeline-time.ts';

test('maximum-size tempo maps invert one frame without quadratic event projections', () => {
	const tempoMap = {
		mode: 'musical' as const,
		events: Array.from({ length: 4_096 }, (_, index) => ({
			id: `tempo-${String(index)}`,
			beat: { num: index * 4, den: 1 },
			bpm: { num: index % 2 ? 90 : 120, den: 1 },
		})),
	};
	const targetBeat = { num: 4_095 * 4 + 1, den: 1 };
	const targetFrame = beatToSampleFrame(targetBeat, tempoMap, 48_000);
	const startedAt = performance.now();
	const resolved = sampleFrameToBeat(targetFrame, tempoMap, 48_000);
	const elapsed = performance.now() - startedAt;
	assert.deepEqual(resolved, targetBeat);
	assert.ok(elapsed < 750, `tempo-map inversion took ${String(Math.round(elapsed))} ms`);
});

for (const mode of ['musical', 'sampleLocked'] as const) test(`inverse ${mode} boundaries use the validated event facts`, () => {
	let reads = 0;
	const tempoMap: HoldTempoMap = { mode, events: Array.from({ length: 128 }, (_, index) => ({
		get beat() { reads++; return { num: index, den: 1 }; }, bpm: { num: 120, den: 1 },
		...(mode === 'sampleLocked' ? { samplePosition: (24_000 * index) as SampleFrame } : {}),
	})) };
	assert.deepEqual(sampleFrameRangeToBeats(12_000, 3_060_000, tempoMap, 48_000), [{ num: 1, den: 2 }, { num: 255, den: 2 }]);
	assert.equal(reads, 130);
	reads = 0;
	const projectBeat = createSampleFrameBeatProjector(tempoMap, 48_000);
	assert.deepEqual(projectBeat(3_060_000), { num: 255, den: 2 });
	assert.equal(reads, 256);
});

test('sample-locked beat derivation reads each held tempo once', () => {
	let bpmReads = 0;
	const rates = [120, 60, 180];
	const events = rates.map((num, index) => ({
		samplePosition: index * 48_000,
		get bpm() { bpmReads++; return { num, den: 1 }; },
	}));
	assert.deepEqual(deriveSampleLockedTempoEventBeats(events, 48_000), [
		{ num: 0, den: 1 }, { num: 2, den: 1 }, { num: 3, den: 1 },
	]);
	assert.equal(bpmReads, rates.length);
});

test('inverse and sample-locked editing keep exact sample quanta at safe integer rates', () => {
	const sampleRate = Number.MAX_SAFE_INTEGER - 8;
	const tempoMap: HoldTempoMap = { mode: 'musical', events: [{ beat: { num: 0, den: 1 }, bpm: { num: 60, den: 1 } }] };
	const expected = { num: 1, den: sampleRate };
	assert.deepEqual(sampleFrameToBeat(1, tempoMap, sampleRate), expected);
	assert.deepEqual(createSampleFrameBeatProjector(tempoMap, sampleRate)(1), expected);
	assert.deepEqual(deriveSampleLockedTempoEventBeats([
		{ samplePosition: 0, bpm: { num: 60, den: 1 } }, { samplePosition: 1, bpm: { num: 80, den: 1 } },
	], sampleRate)[1], expected);
});
