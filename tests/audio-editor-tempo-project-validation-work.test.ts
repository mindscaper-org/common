/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { validateProjectFoundation } from '../src/common/editor/project-foundation-validation.ts';

const NOW = '2026-08-14T11:00:00.000Z';
const BPM = { num: 120, den: 1 };
const MEDIA = { sources: [], clips: [], tracks: [], binClips: [] };

function fixture(mode: 'musical' | 'sampleLocked', size = 128) {
	const events = Array.from({ length: size }, (_, index) => ({
		id: `validation-tempo-${index}`, beat: { num: index, den: 1 }, bpm: BPM,
		...(mode === 'sampleLocked' ? { samplePosition: 24_000 * index } : {}),
	}));
	const signatureMap = { events: Array.from({ length: size }, (_, index) => ({
		id: `validation-signature-${index}`, bar: index, numerator: 4, denominator: 4,
	})) };
	const tempoMap = { mode, events };
	const project = createCurrentAudioEditorProject({ now: NOW, tempoMap, signatureMap });
	return { project: { ...project, tempoMap, signatureMap }, events };
}

function watchBeats(events: ReturnType<typeof fixture>['events']): () => number {
	let reads = 0;
	for (const event of events) {
		const beat = event.beat;
		Object.defineProperty(event, 'beat', { enumerable: true, get() { reads++; return beat; } });
	}
	return () => reads;
}

test('musical extent and inverse closure use the same validated tempo boundaries', () => {
	const { project, events } = fixture('musical');
	const reads = watchBeats(events);
	assert.equal(validateProjectFoundation(project, MEDIA), true);
	assert.equal(reads(), 2 * events.length);
	const root = events[0]!;
	const last = events.at(-1)!;
	assert.throws(() => validateProjectFoundation({
		...project, tempoMap: { mode: 'musical', events: [
			root, { ...last, beat: { num: 1_000_000_000_000, den: 1 }, bpm: { num: 960, den: 1 } },
		] },
	}, MEDIA), /safe integer/u);
	assert.throws(() => validateProjectFoundation({
		...project, tempoMap: { mode: 'musical', events: [
			root, { ...last, beat: { num: 1, den: Number.MAX_SAFE_INTEGER } },
		] },
	}, MEDIA), /safe rational denominator/u);
});

test('sample-locked inverse closure shares held-beat authority validation', () => {
	const { project, events } = fixture('sampleLocked');
	const reads = watchBeats(events);
	assert.equal(validateProjectFoundation(project, MEDIA), true);
	assert.equal(reads(), 2 * events.length);
	const root = events[0]!;
	const final = { id: 'terminal', beat: { num: Number.MAX_SAFE_INTEGER, den: 24_000 },
		bpm: { num: 997, den: 1 }, samplePosition: Number.MAX_SAFE_INTEGER };
	assert.throws(() => validateProjectFoundation({
		...project, tempoMap: { mode: 'sampleLocked', events: [root, final] },
	}, MEDIA), /safe rational value/u);
	assert.throws(() => validateProjectFoundation({
		...project, tempoMap: { mode: 'sampleLocked', events: [
			root, { ...final, samplePosition: 24_000, beat: { num: 2, den: 1 } },
		] },
	}, MEDIA), /must equal its exact sample authority/u);
});

test('tempo and signature stable IDs are admitted once per persisted map', context => {
	const { project, events } = fixture('musical');
	const trim = String.prototype.trim;
	const reads = { tempo: 0, signature: 0 };
	context.mock.method(String.prototype, 'trim', function (this: string) {
		if (this.startsWith('validation-tempo-')) reads.tempo++;
		if (this.startsWith('validation-signature-')) reads.signature++;
		return trim.call(this);
	});
	assert.equal(validateProjectFoundation(project, MEDIA), true);
	assert.deepEqual(reads, { tempo: events.length, signature: events.length });
	assert.throws(() => validateProjectFoundation({
		...project, tempoMap: { mode: 'musical', events: [events[0]!, { ...events[1]!, id: events[0]!.id }] },
	}, MEDIA), /duplicate ID/u);
	const signatures = project.signatureMap.events;
	assert.throws(() => validateProjectFoundation({
		...project, signatureMap: { events: [signatures[0]!, { ...signatures[1]!, id: signatures[0]!.id }] },
	}, MEDIA), /duplicate ID/u);
});
