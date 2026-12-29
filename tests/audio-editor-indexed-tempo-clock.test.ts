/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createIndexedBeatFrameProjector, createIndexedTempoClock } from '../src/common/editor/indexed-tempo-projector.ts';
import { beatToSampleFrame, secondsToSampleFrame, type HoldTempoMap, type SampleFrame } from '../src/common/editor/timeline-time.ts';
import { createCurrentAudioEditorProject, validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const musical: HoldTempoMap = { mode: 'musical', events: [
	{ beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } },
	{ beat: { num: 8, den: 1 }, bpm: { num: 60, den: 1 } },
] };

test('continuous source time retains fractions of a project sample in both directions', () => {
	const clock = createIndexedTempoClock(musical, 8_000);
	assert.ok(Object.isFrozen(clock));
	assert.equal(clock.beatAtTime(1 / 16_000), 1 / 8_000);
	assert.equal(clock.timeAtBeat(.250125), .1250625);
	for (const seconds of [4.5, 1 / 16_000, 20.25, 0, 2.125]) {
		assert.equal(clock.timeAtBeat(clock.beatAtTime(seconds)), seconds);
	}
});

test('sample-locked clock events remain active at their authoritative sample positions', () => {
	const sampleLocked: HoldTempoMap = { mode: 'sampleLocked', events: musical.events.map(event => ({ ...event,
		samplePosition: secondsToSampleFrame(event.beat.num === 0 ? 0 : 4, 8_000) })) };
	const first = createIndexedTempoClock(musical, 8_000), second = createIndexedTempoClock(sampleLocked, 8_000);
	for (const seconds of [0, .0000625, 3.9999375, 4, 4.1250625, 9]) {
		assert.equal(second.beatAtTime(seconds), first.beatAtTime(seconds));
		assert.equal(second.timeAtBeat(first.beatAtTime(seconds)), seconds);
	}
});

test('sample-locked clocks require increasing positions from sample zero', () => {
	for (const positions of [[0, 96_000, 48_000], [0, 48_000, 48_000], [3, 48_000, 96_000]]) {
		const malformed: HoldTempoMap = { mode: 'sampleLocked', events: positions.map((samplePosition, index) => ({
			beat: { num: index, den: 1 }, bpm: { num: 120, den: 1 }, samplePosition: samplePosition as SampleFrame,
		})) };
		assert.throws(() => createIndexedTempoClock(malformed, 48_000), /increase from sample zero/u);
		assert.throws(() => createIndexedBeatFrameProjector(malformed, 48_000), /increase from sample zero/u);
		assert.throws(() => beatToSampleFrame(1, malformed, 48_000), /increase from sample zero/u);
	}
});

test('indexed frame callers retain point rounding and exact-frame admission', () => {
	const project = createIndexedBeatFrameProjector(musical, 8_000);
	for (const beat of [0, .250125, 7.99, 8, 8.125, 16.125]) assert.equal(project(beat), beatToSampleFrame(beat, musical, 8_000));
	assert.equal(project(.250125), 1001);
	assert.throws(() => createIndexedBeatFrameProjector(musical, 8_000, { requireExact: true })(.250125), /exact sample frame/u);
});

test('indexed frame queries read each authored fraction component once', () => {
	const resolve = createIndexedBeatFrameProjector(musical, 48_000);
	const reads = { numerator: 0, denominator: 0 };
	const target = {
		get num() { reads.numerator++; return 3; },
		get den() { reads.denominator++; return 2; },
	};
	assert.equal(resolve(target), 36_000);
	assert.deepEqual(reads, { numerator: 1, denominator: 1 });
});

test('a prepared tempo index derives the sample clock scale once for indexing and queries', context => {
	const rate = 44_123;
	const bigInt = BigInt;
	let rateReads = 0;
	context.mock.method(globalThis, 'BigInt', (value: string | number | bigint | boolean) => {
		if (value === rate) rateReads++;
		return bigInt(value);
	});
	const resolve = createIndexedBeatFrameProjector(musical, rate);
	assert.equal(resolve(8), rate * 4);
	assert.equal(resolve(9), rate * 5);
	assert.equal(resolve(10), rate * 6);
	assert.equal(rateReads, 1);
});

test('the prepared clock detaches event facts and rejects invalid elapsed seconds', () => {
	const input = structuredClone(musical);
	const clock = createIndexedTempoClock(input, 48_000);
	Reflect.set(input.events[0]!.bpm, 'num', 30);
	assert.equal(clock.timeAtBeat(4), 2);
	for (const seconds of [-1, Number.NaN, Infinity]) assert.throws(() => clock.beatAtTime(seconds), RangeError);
});

for (const count of [100, 200]) test(`${count} admitted rational tempo events retain a finite continuous clock`, () => {
	const tempoMap: HoldTempoMap = { mode: 'musical', events: createFixtureArray(count, (index) => ({
		beat: { num: index, den: 1 }, bpm: { num: 10_001 + index, den: 100 },
	})) };
	const project = createCurrentAudioEditorProject({ id: `tempo-${count}`, sampleRate: 8_000, tempoMap });
	assert.equal(validateCurrentAudioEditorProject(project), true);
	const seconds = createIndexedTempoClock(tempoMap, 8_000).timeAtBeat(count);
	assert.ok(Number.isFinite(seconds), 'accumulated exact fractions must not overflow their floating conversion');
	assert.equal(Math.round(seconds * 8_000), createIndexedBeatFrameProjector(tempoMap, 8_000)(count));
});

for (const mode of ['musical', 'sampleLocked'] as const) test(`${mode} tempo indexes validate and read each event once`, () => {
	let reads = 0;
	const events = new Proxy(createFixtureArray(128, (index) => ({
		beat: { num: index, den: 1 }, bpm: { num: 120, den: 1 },
		...(mode === 'sampleLocked' ? { samplePosition: (index * 24_000) as SampleFrame } : {}),
	})), { get(target, key, receiver) {
		if (typeof key === 'string' && /^\d+$/u.test(key)) reads += 1;
		return Reflect.get(target, key, receiver);
	} });
	const tempoMap = { mode, events };
	assert.equal(createIndexedBeatFrameProjector(tempoMap, 48_000)(128), 3_072_000);
	assert.equal(reads, 128);
	reads = 0;
	const clock = createIndexedTempoClock(tempoMap, 48_000);
	assert.equal(clock.timeAtBeat(128), 64);
	assert.equal(clock.beatAtTime(64), 128);
	assert.equal(reads, 128);
});

for (const mode of ['musical', 'sampleLocked'] as const) test(`${mode} single-beat projection reads each tempo event once`, () => {
	let reads = 0;
	const events = createFixtureArray(128, (index) => ({
		get beat() { reads++; return { num: index, den: 1 }; },
		bpm: { num: index < 64 ? 120 : 60, den: 1 },
		...(mode === 'sampleLocked' ? { samplePosition: ((Math.min(index, 64) + Math.max(0, index - 64) * 2) * 24_000) as SampleFrame } : {}),
	}));
	const tempoMap = { mode, events };
	assert.equal(beatToSampleFrame(128, tempoMap, 48_000), 4_608_000);
	assert.equal(reads, 128);
	assert.equal(beatToSampleFrame(-0.25, tempoMap, 48_000), -6_000);
	assert.equal(beatToSampleFrame(64, tempoMap, 48_000), 1_536_000);
	assert.equal(beatToSampleFrame(64.00001, tempoMap, 48_000, 'enclosingEnd'), 1_536_001);
	Reflect.set(events[127]!.bpm, 'num', 0);
	assert.throws(() => beatToSampleFrame(1, tempoMap, 48_000), /bpm must be positive/u);
});

test('the inverse clock keeps exact samples per minute across safe integer rates', () => {
	const tempoMap: HoldTempoMap = { mode: 'musical', events: [{ beat: { num: 0, den: 1 }, bpm: { num: 60, den: 1 } }] };
	const clock = createIndexedTempoClock(tempoMap, Number.MAX_SAFE_INTEGER - 8);
	assert.equal(clock.timeAtBeat(7.99), 7.99);
	assert.equal(clock.beatAtTime(7.99), 7.99);
});
