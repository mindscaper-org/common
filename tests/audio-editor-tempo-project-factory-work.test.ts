/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectFoundation } from '../src/common/editor/project-foundation-factory.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import {
	deriveSampleLockedTempoEventBeats, validateTempoInverseRationalClosure, validateTempoMapGeometry,
} from '../src/common/editor/timeline-tempo-inverse.ts';
import type { SampleFrame } from '../src/common/editor/timeline-time.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const NOW = '2026-08-14T11:00:00.000Z';
const BPM = { num: 120, den: 1 };

test('sample-locked validation shares each exact beat increment between forward and inverse checks', context => {
	const freeze = Object.freeze;
	let quanta = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value && value.numerator === 1n
			&& 'denominator' in value && (value.denominator === 24_000n || value.denominator === 32_000n)) quanta++;
		return freeze(value);
	});
	const events = createFixtureArray(128, (index) => ({
		id: `sample-${index}`, beat: { num: index, den: 1 }, bpm: { num: index % 2 ? 90 : 120, den: 1 },
		samplePosition: (Math.floor(index / 2) * 56_000 + (index % 2 ? 24_000 : 0)) as SampleFrame,
	}));
	const map = { mode: 'sampleLocked' as const, events };
	validateTempoMapGeometry(map, 48_000);
	assert.ok(quanta <= events.length + 1, `prepared ${quanta} exact beat increments`);
	assert.throws(() => validateTempoMapGeometry({
		...map, events: [{ ...events[0]!, beat: { num: 1, den: 1 } }, ...events.slice(1)],
	}, 48_000), /exact sample authority/u);
	assert.throws(() => deriveSampleLockedTempoEventBeats([
		{ bpm: { num: 1, den: 4_000_000_000 }, samplePosition: 0 },
		{ bpm: BPM, samplePosition: 2 },
	], 48_000), /safe integer domain/u);
});

test('inverse closure reduces the result only when its numerator needs it', context => {
	const freeze = Object.freeze;
	let sums = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value && typeof value.numerator === 'bigint'
			&& value.numerator > 1n && value.numerator % 24_000n === 1n
			&& 'denominator' in value && value.denominator === 24_000n) sums++;
		return freeze(value);
	});
	const events = createFixtureArray(64, (index) => ({
		id: `musical-${index}`, beat: { num: index, den: 1 }, bpm: BPM,
	}));
	const map = { mode: 'musical' as const, events };
	validateTempoInverseRationalClosure(map, 48_000);
	assert.equal(sums, 0);

	const event = events[1]!;
	const largeBeat = { num: Number.MAX_SAFE_INTEGER, den: 24_000 };
	assert.doesNotThrow(() => validateTempoInverseRationalClosure({
		...map, events: [events[0]!, { ...event, beat: largeBeat }],
	}, 48_000));
	assert.throws(() => validateTempoInverseRationalClosure({
		...map, events: [events[0]!, { ...event, beat: { ...largeBeat, den: 1 } }],
	}, 48_000), /safe rational value/u);
});

test('sample-locked foundation creation shares beat authority and inverse closure work', context => {
	const events = createFixtureArray(128, (index) => ({
		id: `sample-tempo-${index}`, beat: { num: index, den: 1 }, bpm: BPM,
		samplePosition: index * 24_000,
	}));
	const freeze = Object.freeze;
	let exactTempos = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value && value.numerator === 120n
			&& 'denominator' in value && value.denominator === 1n) exactTempos++;
		return freeze(value);
	});
	const foundation = createProjectFoundation({ now: NOW, tempoMap: { mode: 'sampleLocked', events } });
	assert.ok(exactTempos < 6 * events.length, `prepared ${exactTempos} exact tempo records`);
	assert.deepEqual(foundation.tempoMap, { mode: 'sampleLocked', events });
	assert.throws(() => createProjectFoundation({
		now: NOW, tempoMap: { mode: 'sampleLocked', events: [
			events[0]!, { ...events[1]!, beat: { num: 2, den: 1 } },
		] },
	}), /exact sample authority/u);
	assert.throws(() => createProjectFoundation({
		now: NOW, tempoMap: { mode: 'sampleLocked', events: [events[0]!, {
			...events[1]!, samplePosition: Number.MAX_SAFE_INTEGER,
			beat: { num: Number.MAX_SAFE_INTEGER, den: 24_000 }, bpm: { num: 997, den: 1 },
		}] },
	}), /safe rational value/u);
});

test('project construction clones map metadata without copying the input event inventories a second time', context => {
	const opaque = { version: 1, bytes: Uint8Array.of(0, 127, 255) };
	const tempoMap = {
		events: createFixtureArray(64, (index) => ({
			id: `tempo-source-${index}`, beat: { num: index, den: 1 }, bpm: BPM,
			opaqueExtensions: index ? {} : opaque,
		})),
		mode: 'musical',
		opaqueExtensions: opaque,
	};
	const signatureMap = {
		opaqueExtensions: opaque,
		events: createFixtureArray(64, (index) => ({
			id: `signature-source-${index}`, bar: index, numerator: 4, denominator: 4,
		})),
	};
	const clone = structuredClone;
	let copies = 0;
	context.mock.method(globalThis, 'structuredClone', (value: unknown, options?: StructuredSerializeOptions) => {
		if (value && typeof value === 'object' && 'events' in value
			&& (value.events === tempoMap.events || value.events === signatureMap.events)) copies++;
		return clone(value, options);
	});
	const project = createCurrentAudioEditorProject({ now: NOW, tempoMap, signatureMap });
	assert.equal(copies, 0);
	assert.deepEqual(project.tempoMap, tempoMap);
	assert.deepEqual(project.signatureMap, signatureMap);
	assert.deepEqual(Object.keys(project.tempoMap), Object.keys(tempoMap));
	assert.deepEqual(Object.keys(project.signatureMap), Object.keys(signatureMap));
	assert.notEqual(project.tempoMap.events[0], tempoMap.events[0]);
	assert.notEqual((project.tempoMap as Record<string, unknown>).opaqueExtensions, opaque);
	assert.notEqual(project.signatureMap.opaqueExtensions, opaque);
});
