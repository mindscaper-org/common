/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectFoundation } from '../src/common/editor/project-foundation-factory.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { validateTempoMapGeometry } from '../src/common/editor/timeline-tempo-inverse.ts';
import { normalizeRational } from '../src/common/editor/timeline-time.ts';
import type { SampleFrame } from '../src/common/editor/timeline-time.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const NOW = '2026-08-14T11:00:00.000Z';

function event(index: number, overrides: Readonly<Record<string, unknown>> = {}) {
	return { id: `event-${index}`, beat: { num: index, den: 1 }, bpm: { num: 120, den: 1 }, ...overrides };
}

for (const [label, mode, events, reason] of [
	['an unsupported mode', 'custom', [event(0)], /mode.*unsupported/u],
	['a malformed event list', 'musical', 12, /event.*array/u],
	['a nonzero musical origin', 'musical', [event(1)], /begin at beat zero/u],
	['descending musical beats', 'musical', [event(0), event(2), event(1)], /beats.*increas/u],
	['an unrepresentable sample boundary', 'musical', [
		event(0, { bpm: { num: 1, den: 1 } }), event(1, { beat: { num: Number.MAX_SAFE_INTEGER - 2, den: 24_000 } }),
	], /safe integer/u],
	['duplicate event IDs', 'musical', [event(0), event(1, { id: 'event-0' })], /duplicate.*ID/iu],
	['tempo above the document limit', 'sampleLocked', [event(0, { bpm: { num: 1_001, den: 1 }, samplePosition: 0 })], /1000 BPM/u],
] as const) {
	test(`neutral foundation construction refuses ${label}`, () => {
		assert.throws(() => createProjectFoundation({ now: NOW, tempoMap: { mode, events } }), reason);
	});
}

test('neutral construction caps sample-locked inventories before normalizing their rows', context => {
	const events = createFixtureArray(4_097, (index) => event(index, { samplePosition: index * 24_000 }));
	const clone = structuredClone;
	let clonedFirst = false;
	context.mock.method(globalThis, 'structuredClone', (value: unknown, options?: StructuredSerializeOptions) => {
		if (value === events[0]) clonedFirst = true;
		return clone(value, options);
	});
	assert.throws(() => createProjectFoundation({ now: NOW, tempoMap: { mode: 'sampleLocked', events } }), /4096|bounded/u);
	assert.equal(clonedFirst, false);
});

function signature(index: number, overrides: Readonly<Record<string, unknown>> = {}) {
	return { id: `signature-${index}`, bar: index, numerator: 4, denominator: 4, ...overrides };
}

for (const [label, events, reason] of [
	['a malformed signature inventory', { length: 1 }, /signature.*array/u],
	['a signature map without a root bar', [signature(1)], /begin at bar zero/u],
	['an out-of-order signature change', [signature(0), signature(2), signature(1)], /bars must increase/u],
	['a non-binary signature denominator', [signature(0), signature(1, { denominator: 3 })], /power-of-two/u],
	['an out-of-range signature numerator', [signature(0), signature(1, { numerator: 1_001 })], /bounded numerator/u],
	['duplicate signature IDs', [signature(0), signature(1, { id: 'signature-0' })], /duplicate.*ID/iu],
] as const) {
	test(`neutral foundation construction refuses ${label}`, () => {
		assert.throws(() => createProjectFoundation({ now: NOW, signatureMap: { events } }), reason);
	});
}

test('integer rational normalization keeps exact canonical values without reconstructing BigInt operands', context => {
	const toBigInt = BigInt;
	let conversions = 0;
	context.mock.method(globalThis, 'BigInt', (value: string | number | bigint | boolean) => {
		conversions++;
		return toBigInt(value);
	});
	const limit = { maximumDenominator: Number.MAX_SAFE_INTEGER };
	assert.deepEqual(normalizeRational({ num: -450, den: -60 }), { num: 15, den: 2 });
	assert.deepEqual(normalizeRational(-7), { num: -7, den: 1 });
	assert.deepEqual(normalizeRational({ num: -0, den: -15 }), { num: 0, den: 1 });
	assert.deepEqual(normalizeRational({ num: 9_007_199_254_740_989, den: -9_007_199_254_740_991 }, limit), {
		num: -9_007_199_254_740_989, den: 9_007_199_254_740_991,
	});
	assert.equal(conversions, 0);
	assert.deepEqual(normalizeRational(0.1), { num: 1, den: 10 });
	assert.throws(() => normalizeRational({ num: 1, den: 0 }), /cannot be zero/u);
	assert.throws(() => normalizeRational({ num: Number.MAX_SAFE_INTEGER + 1, den: 3 }), /safe integer/u);
});

test('sample-locked geometry prepares equal held tempos once without trusting mutable event identity', context => {
	const freeze = Object.freeze;
	let exactTempos = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value && value.numerator === 120n
			&& 'denominator' in value && value.denominator === 1n) exactTempos++;
		return freeze(value);
	});
	const events = createFixtureArray(96, (index) => ({
		id: `held-${index}`, beat: { num: index, den: 1 }, bpm: { num: 120, den: 1 },
		samplePosition: (24_000 * index) as SampleFrame,
	}));
	const map = { mode: 'sampleLocked' as const, events };
	validateTempoMapGeometry(map, 48_000);
	assert.equal(exactTempos, 1);
	events[0]!.bpm.num = 90;
	assert.throws(() => validateTempoMapGeometry(map, 48_000), /exact sample authority/u);
});

test('current and Soundscaper project admission do not repeatedly prepare identical held tempos', context => {
	const freeze = Object.freeze;
	let exactTempos = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value && value.numerator === 120n
			&& 'denominator' in value && value.denominator === 1n) exactTempos++;
		return freeze(value);
	});
	const events = createFixtureArray(128, (index) => event(index, { samplePosition: 24_000 * index }));
	const tempoMap = { mode: 'sampleLocked', events };
	for (const create of [createCurrentAudioEditorProject, createSoundscaperProject]) {
		exactTempos = 0;
		assert.deepEqual(create({ now: NOW, tempoMap }).tempoMap, tempoMap);
		assert.ok(exactTempos < 2 * events.length, `prepared ${exactTempos} identical tempo fractions`);
	}
});
