/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createSampleFrameBeatProjector, deriveSampleLockedTempoEventBeats, sampleFrameRangeToBeats, sampleFrameToBeat, validateSampleLockedTempoBeatAuthority } from '../src/common/editor/timeline-tempo-inverse.ts';
import { beatToSampleFrame, type HoldTempoMap, type SampleFrame } from '../src/common/editor/timeline-time.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

test('maximum-size tempo maps invert one frame without quadratic event projections', () => {
	const tempoMap = {
		mode: 'musical' as const,
		events: createFixtureArray(4_096, (index) => ({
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
	const tempoMap: HoldTempoMap = { mode, events: createFixtureArray(128, (index) => ({
		get beat() { reads++; return { num: index, den: 1 }; }, bpm: { num: 120, den: 1 },
		...(mode === 'sampleLocked' ? { samplePosition: (24_000 * index) as SampleFrame } : {}),
	})) };
	assert.deepEqual(sampleFrameRangeToBeats(12_000, 3_060_000, tempoMap, 48_000), [{ num: 1, den: 2 }, { num: 255, den: 2 }]);
	assert.equal(reads, 128);
	reads = 0;
	const projectBeat = createSampleFrameBeatProjector(tempoMap, 48_000);
	assert.deepEqual(projectBeat(3_060_000), { num: 255, den: 2 });
	assert.equal(reads, 128);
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

test('inverse and sample-locked derivation accept a safe sum with an oversized intermediate offset', () => {
	const sampleRate = 48_000;
	const frame = 68_757_246_219_398 as SampleFrame;
	const expected = { num: 900_719_925_474_113, den: 288_000 };
	const events = [
		{ beat: { num: 0, den: 1 }, bpm: { num: 123, den: 1 }, samplePosition: 0 as SampleFrame },
		{ beat: { num: 41, den: 960_000 }, bpm: { num: 131, den: 1 }, samplePosition: 1 as SampleFrame },
	];
	const tempoMap: HoldTempoMap = { mode: 'sampleLocked', events };
	assert.deepEqual(sampleFrameToBeat(frame, tempoMap, sampleRate), expected);
	assert.deepEqual(sampleFrameRangeToBeats(1, frame, tempoMap, sampleRate), [events[1]!.beat, expected]);
	assert.deepEqual(createSampleFrameBeatProjector(tempoMap, sampleRate)(frame), expected);
	assert.deepEqual(deriveSampleLockedTempoEventBeats([...events, { samplePosition: frame, bpm: { num: 120, den: 1 } }], sampleRate)[2], expected);
	assert.throws(() => sampleFrameToBeat(frame + 1, tempoMap, sampleRate), /safe integer domain/u);
});

test('one-shot inversion retains the admitted tempo at the chosen boundary', () => {
	let reads = 0;
	const tempoMap: HoldTempoMap = { mode: 'musical', events: [{ beat: { num: 0, den: 1 },
		get bpm() { return { num: ++reads === 1 ? 120 : 0, den: 1 }; },
	}] };
	assert.deepEqual(sampleFrameToBeat(12_000, tempoMap, 48_000), { num: 1, den: 2 });
	assert.equal(reads, 1);
});

test('prepared inverse searches the validated frame order without a prefix pass', context => {
	const tempoMap: HoldTempoMap = { mode: 'musical', events: createFixtureArray(128, (index) => ({
		beat: { num: index, den: 1 }, bpm: { num: 120, den: 1 },
	})) };
	let prefixComparisons = 0;
	const max = Math.max;
	context.mock.method(Math, 'max', (...values: number[]) => {
		if (values.length === 2 && values[1] === values[0]! + 24_000) prefixComparisons++;
		return max(...values);
	});
	const projectBeat = createSampleFrameBeatProjector(tempoMap, 48_000);
	assert.deepEqual(projectBeat(3_048_001), { num: 3_048_001, den: 24_000 });
	assert.equal(prefixComparisons, 0);
	const aliasedFrames: HoldTempoMap = { mode: 'musical', events: [
		{ beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } },
		{ beat: { num: 1, den: 1_000_000 }, bpm: { num: 60, den: 1 } },
		{ beat: { num: 1, den: 500_000 }, bpm: { num: 180, den: 1 } },
	] };
	const projectAliased = createSampleFrameBeatProjector(aliasedFrames, 48_000);
	assert.deepEqual(projectAliased(0), { num: 1, den: 500_000 });
	assert.deepEqual(projectAliased(1), { num: 129, den: 2_000_000 });
});

test('prepared inverse retains exact clock increments and advances once per query', context => {
	const tempoMap: HoldTempoMap = { mode: 'musical', events: [{
		beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 },
	}] };
	const freeze = Object.freeze;
	let exactFractions = 0;
	let publicIncrements = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object') {
			if ('numerator' in value && typeof value.numerator === 'bigint') exactFractions++;
			if ('num' in value && value.num === 1 && 'den' in value && value.den === 24_000) publicIncrements++;
		}
		return freeze(value);
	});

	const projectBeat = createSampleFrameBeatProjector(tempoMap, 48_000);
	assert.equal(publicIncrements, 0);
	exactFractions = 0;
	assert.deepEqual(projectBeat(12_000), { num: 1, den: 2 });
	assert.equal(exactFractions, 1);
});

test('one-shot inversion reuses the exact increment for edges in the same tempo segment', context => {
	const tempoMap: HoldTempoMap = { mode: 'musical', events: [{
		beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 },
	}] };
	const freeze = Object.freeze;
	let increments = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value
			&& value.numerator === 1n && 'denominator' in value && value.denominator === 24_000n) increments++;
		return freeze(value);
	});
	assert.deepEqual(sampleFrameRangeToBeats(12_000, 18_000, tempoMap, 48_000), [{ num: 1, den: 2 }, { num: 3, den: 4 }]);
	assert.equal(increments, 1);
});

test('sample-locked authority validates each event in one derivation pass', () => {
	let reads = 0;
	const raw = createFixtureArray(128, (index) => ({
		beat: { num: index, den: 1 }, bpm: { num: 120, den: 1 }, samplePosition: (24_000 * index) as SampleFrame,
	}));
	const events = new Proxy(raw, { get(target, key, receiver) {
		if (typeof key === 'string' && /^\d+$/u.test(key)) reads++;
		return Reflect.get(target, key, receiver) as unknown;
	} });
	const tempoMap: HoldTempoMap = { mode: 'sampleLocked', events };
	assert.equal(validateSampleLockedTempoBeatAuthority(tempoMap, 48_000), true);
	assert.equal(reads, 128);
	raw[127]!.beat.num = 128;
	assert.throws(() => validateSampleLockedTempoBeatAuthority(tempoMap, 48_000), /must equal its exact sample authority/u);
});

test('sample-lock derivation reuses exact sample increments across adjacent equal tempos', context => {
	const freeze = Object.freeze;
	let increments = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value && value.numerator === 1n
			&& 'denominator' in value && (value.denominator === 24_000n || value.denominator === 32_000n)) increments++;
		return freeze(value);
	});
	const events = createFixtureArray(64, (index) => {
		const bpm = index < 32 ? 120 : 90;
		return { samplePosition: 48_000 * index, bpm: index % 2 ? { num: bpm * 2, den: 2 } : { num: bpm, den: 1 } };
	});

	const beats = deriveSampleLockedTempoEventBeats(events, 48_000);

	assert.deepEqual(beats[32], { num: 64, den: 1 });
	assert.deepEqual(beats.at(-1), { num: 221, den: 2 });
	assert.equal(increments, 2);
});
