/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectFoundation } from '../src/common/editor/project-foundation-factory.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';

const NOW = '2026-08-14T11:00:00.000Z';
const BPM = { num: 120, den: 1 };

test('sample-locked foundation creation shares beat authority and inverse closure work', context => {
	const events = Array.from({ length: 128 }, (_, index) => ({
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
		events: Array.from({ length: 64 }, (_, index) => ({
			id: `tempo-source-${index}`, beat: { num: index, den: 1 }, bpm: BPM,
			opaqueExtensions: index ? {} : opaque,
		})),
		mode: 'musical',
		opaqueExtensions: opaque,
	};
	const signatureMap = {
		opaqueExtensions: opaque,
		events: Array.from({ length: 64 }, (_, index) => ({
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
