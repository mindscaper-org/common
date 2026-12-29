/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { applyEditorCommand } from '../src/common/editor/commands.js';
import { createTempoSignatureRuntimeHandlers } from '../src/common/editor/commands/tempo-signature-runtime.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const NOW = '2026-08-14T11:00:00.000Z';
const BPM = { num: 120, den: 1 };

function projectDraft(mode: 'musical' | 'sampleLocked', size = 128) {
	return {
		sampleRate: 48_000,
		tempoMap: { mode, events: createFixtureArray(size, (index) => ({
			id: `tempo-${index}`, beat: { num: index, den: 1 }, bpm: BPM,
			...(mode === 'sampleLocked' ? { samplePosition: 24_000 * index } : {}),
		})) },
		signatureMap: { events: [{ id: 'signature-root', bar: 0, numerator: 4, denominator: 4 }] },
	};
}

function countReads<Event extends object, Key extends keyof Event>(events: readonly Event[], key: Key): () => number {
	let reads = 0;
	for (const event of events) {
		const value = event[key];
		Object.defineProperty(event, key, { configurable: true, enumerable: true, get() { reads++; return value; } });
	}
	return () => reads;
}

test('adding held tempo events probes only the sorted coordinate needed for insertion', () => {
	const handlers = createTempoSignatureRuntimeHandlers();
	for (const mode of ['musical', 'sampleLocked'] as const) {
		const draft = projectDraft(mode);
		handlers['tempo-event/update'](draft, { type: 'tempo-event/update', eventId: 'tempo-0', changes: { bpm: BPM } });
		const reads = countReads(draft.tempoMap.events, mode === 'musical' ? 'beat' : 'samplePosition');
		const position = mode === 'musical' ? { beat: { num: 128, den: 1 } } : { samplePosition: 3_072_000 };
		handlers['tempo-event/add'](draft, { type: 'tempo-event/add', event: { id: 'appended', bpm: BPM, ...position } });
		assert.equal(draft.tempoMap.events.at(-1)?.id, 'appended');
		assert.deepEqual(draft.tempoMap.events.at(-1)?.beat, { num: 128, den: 1 });
		assert.ok(reads() < 12, `${mode} append read ${reads()} existing coordinates`);
	}
});

test('moving tempo events preserves exact order and avoids scanning untouched musical beats', () => {
	const handlers = createTempoSignatureRuntimeHandlers();
	const draft = projectDraft('musical');
	handlers['tempo-event/update'](draft, { type: 'tempo-event/update', eventId: 'tempo-0', changes: { bpm: BPM } });
	const reads = countReads(draft.tempoMap.events, 'beat');
	handlers['tempo-event/update'](draft, { type: 'tempo-event/update', eventId: 'tempo-40', changes: { beat: { num: 193, den: 2 } } });
	handlers['tempo-event/update'](draft, { type: 'tempo-event/update', eventId: 'tempo-60', changes: { bpm: { num: 90, den: 1 } } });
	assert.ok(reads() < 20, `two local edits read ${reads()} existing beats`);
	assert.deepEqual(draft.tempoMap.events.slice(95, 98).map(({ id }) => id), ['tempo-96', 'tempo-40', 'tempo-97']);
	assert.throws(() => handlers['tempo-event/update'](draft, {
		type: 'tempo-event/update', eventId: 'tempo-40', changes: { beat: { num: 97, den: 1 } },
	}), /beat already exists/u);
	const project = createCurrentAudioEditorProject({ now: NOW, tempoMap: projectDraft('sampleLocked', 4).tempoMap });
	const command = { type: 'batch', commands: [
		{ type: 'tempo-event/update', eventId: 'tempo-3', changes: { samplePosition: 12_000, bpm: { num: 60, den: 1 } } },
		{ type: 'tempo-event/update', eventId: 'tempo-1', changes: { bpm: { num: 90, den: 1 } } },
	] } as const;
	const edited = applyEditorCommand(project, command, { now: NOW });
	assert.deepEqual(edited.tempoMap.events.map(({ beat }) => beat), [
		{ num: 0, den: 1 }, { num: 1, den: 2 }, { num: 3, den: 4 }, { num: 3, den: 2 },
	]);
	assert.equal(edited.revision, project.revision + 1);
});

test('signature events reuse bar order for appends and middle moves', () => {
	const handlers = createTempoSignatureRuntimeHandlers();
	const draft = projectDraft('musical', 1);
	draft.signatureMap.events = createFixtureArray(128, (index) => ({
		id: `signature-${index}`, bar: index * 2, numerator: 4, denominator: 4,
	}));
	const reads = countReads(draft.signatureMap.events, 'bar');
	handlers['signature-event/add'](draft, {
		type: 'signature-event/add', event: { id: 'new-signature', bar: 256, numerator: 7, denominator: 8 },
	});
	handlers['signature-event/update'](draft, {
		type: 'signature-event/update', eventId: 'new-signature', changes: { bar: 71 },
	});
	assert.ok(reads() < 24, `signature edits read ${reads()} existing bars`);
	assert.deepEqual(draft.signatureMap.events.slice(35, 38).map(({ id }) => id), ['signature-35', 'new-signature', 'signature-36']);
	assert.throws(() => handlers['signature-event/update'](draft, {
		type: 'signature-event/update', eventId: 'new-signature', changes: { bar: 70 },
	}), /bar already exists/u);
	assert.deepEqual(draft.signatureMap.events.slice(35, 38).map(({ bar }) => bar), [70, 71, 72]);
});

test('the latest held tempo and signature events resolve directly for removal', () => {
	const handlers = createTempoSignatureRuntimeHandlers();
	const draft = projectDraft('musical');
	draft.signatureMap.events = createFixtureArray(128, (index) => ({
		id: `signature-${index}`, bar: index, numerator: 4, denominator: 4,
	}));
	const tempoReads = countReads(draft.tempoMap.events, 'id');
	const signatureReads = countReads(draft.signatureMap.events, 'id');
	handlers['tempo-event/remove'](draft, { type: 'tempo-event/remove', eventId: 'tempo-127' });
	handlers['signature-event/remove'](draft, { type: 'signature-event/remove', eventId: 'signature-127' });
	assert.equal(tempoReads(), 1);
	assert.equal(signatureReads(), 1);
	assert.throws(() => handlers['tempo-event/remove'](draft, { type: 'tempo-event/remove', eventId: 'tempo-127' }), /Unknown tempo event/u);
	assert.throws(() => handlers['signature-event/remove'](draft, { type: 'signature-event/remove', eventId: 'signature-0' }), /bar zero/u);
});

test('repeated additions reuse admitted stable event IDs and release removed IDs', () => {
	const handlers = createTempoSignatureRuntimeHandlers();
	const draft = projectDraft('musical');
	draft.signatureMap.events = createFixtureArray(128, (index) => ({
		id: `signature-${index}`, bar: index, numerator: 4, denominator: 4,
	}));
	const tempoReads = countReads(draft.tempoMap.events, 'id');
	const signatureReads = countReads(draft.signatureMap.events, 'id');
	for (let index = 128; index < 256; index++) {
		handlers['tempo-event/add'](draft, {
			type: 'tempo-event/add', event: { id: `tempo-${index}`, beat: { num: index, den: 1 }, bpm: BPM },
		});
		handlers['signature-event/add'](draft, {
			type: 'signature-event/add', event: { id: `signature-${index}`, bar: index, numerator: 4, denominator: 4 },
		});
	}
	assert.ok(tempoReads() <= 256, `tempo additions read ${tempoReads()} initial IDs`);
	assert.ok(signatureReads() <= 256, `signature additions read ${signatureReads()} initial IDs`);
	const project = createCurrentAudioEditorProject({ now: NOW });
	const batch = { type: 'batch', commands: [
		{ type: 'tempo-event/add', event: { id: 'temporary', beat: { num: 3, den: 1 }, bpm: BPM } },
		{ type: 'tempo-event/add', event: { id: 'second', beat: { num: 4, den: 1 }, bpm: BPM } },
		{ type: 'tempo-map/mode-set', mode: 'sampleLocked' },
		{ type: 'tempo-event/remove', eventId: 'temporary' },
		{ type: 'tempo-event/add', event: { id: 'temporary', samplePosition: 12_000, bpm: BPM } },
	] } as const;
	const edited = applyEditorCommand(project, batch, { now: NOW });
	assert.deepEqual(edited.tempoMap.events.map(({ samplePosition }) => samplePosition), [0, 12_000, 96_000]);
	assert.equal(edited.revision, project.revision + 1);
	assert.throws(() => applyEditorCommand(project, { type: 'batch', commands: [...batch.commands,
		{ type: 'tempo-event/add', event: { id: 'second', samplePosition: 120_000, bpm: BPM } },
	] }, { now: NOW }), /tempo event ID second already exists/u);
	assert.throws(() => handlers['signature-event/add'](draft, {
		type: 'signature-event/add', event: { id: 'signature-41', bar: 256, numerator: 7, denominator: 8 },
	}), /signature event ID signature-41 already exists/u);
	handlers['signature-event/remove'](draft, { type: 'signature-event/remove', eventId: 'signature-41' });
	handlers['signature-event/add'](draft, {
		type: 'signature-event/add', event: { id: 'signature-41', bar: 256, numerator: 7, denominator: 8 },
	});
	assert.equal(draft.signatureMap.events.at(-1)?.id, 'signature-41');
});
