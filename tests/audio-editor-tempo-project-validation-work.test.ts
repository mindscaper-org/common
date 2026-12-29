/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { validateAudioEditorProjectV17 } from '../src/common/editor/project-v17-validation.ts';
import { validateProjectFoundation } from '../src/common/editor/project-foundation-validation.ts';
import { createLabel, createLabelTrack } from '../src/common/editor/project-media-factory.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const NOW = '2026-08-14T11:00:00.000Z';
const BPM = { num: 120, den: 1 };
const MEDIA = { sources: [], clips: [], tracks: [], binClips: [] };

function fixture(mode: 'musical' | 'sampleLocked', size = 128) {
	const events = createFixtureArray(size, (index) => ({
		id: `validation-tempo-${index}`, beat: { num: index, den: 1 }, bpm: BPM,
		...(mode === 'sampleLocked' ? { samplePosition: 24_000 * index } : {}),
	}));
	const signatureMap = { events: createFixtureArray(size, (index) => ({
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

test('musical labels reuse the tempo lookup throughout foundation validation', () => {
	const { project, events } = fixture('musical');
	const labels = createFixtureArray(64, (index) => createLabel({
		id: `label-${index}`, anchor: 'musical', startBeat: { num: index, den: 1 }, endBeat: { num: index + 1, den: 1 },
	}));
	const withLabels = createCurrentAudioEditorProject({ ...project, tracks: [createLabelTrack({ id: 'labels', labels })],
		sequences: [{ id: 'main-sequence', rate: { num: 30, den: 1 }, trackIds: ['labels'] }],
	});
	const reads = watchBeats(events);
	assert.equal(validateProjectFoundation({ ...withLabels, tempoMap: project.tempoMap },
		{ ...MEDIA, tracks: withLabels.tracks }), true);
	assert.ok(reads() <= 4 * events.length, `read ${reads()} tempo beats`);
	const collapsedLabel = { ...labels[0]!, endBeat: { num: 1, den: 1_000_000 } };
	assert.throws(() => validateProjectFoundation({ ...withLabels, tempoMap: project.tempoMap },
		{ ...MEDIA, tracks: [{ ...withLabels.tracks[0], labels: [collapsedLabel] }] }), /ordered positive runtime range/u);
});

test('foundation validation uses one read of each authoritative sample-locked event position', () => {
	const { project, events } = fixture('sampleLocked');
	let reads = 0;
	for (const event of events) {
		const sample = event.samplePosition;
		Object.defineProperty(event, 'samplePosition', { enumerable: true, get() { reads++; return sample; } });
	}

	assert.equal(validateProjectFoundation(project, MEDIA), true);
	assert.equal(reads, events.length);
	for (const samplePosition of [0, -1, 24_000.5, '24000', Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => validateProjectFoundation({
			...project, tempoMap: { mode: 'sampleLocked', events: [events[0]!, { ...events[1]!, samplePosition }] },
		}, MEDIA), /sample.*(position|integer)/iu);
	}
});

test('foundation tempo ordering uses the exact geometry of canonically reduced beats', context => {
	const { project, events } = fixture('musical');
	const freeze = Object.freeze;
	let exactBeats = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value && value.numerator === 64n
			&& 'denominator' in value && value.denominator === 1n) exactBeats++;
		return freeze(value);
	});

	assert.equal(validateProjectFoundation(project, MEDIA), true);
	assert.ok(exactBeats <= 3, `created ${exactBeats} exact records for beat 64`);
	assert.throws(() => validateProjectFoundation({
		...project, tempoMap: { mode: 'musical', events: [events[0]!, events[2]!, events[1]!] },
	}, MEDIA), /beats must.*increas/iu);
	assert.throws(() => validateProjectFoundation({
		...project, tempoMap: { mode: 'musical', events: [events[0]!, { ...events[1]!, beat: { num: 2, den: 2 } }] },
	}, MEDIA), /canonically reduced/u);
});

function countExactBeat(context: TestContext, beat: bigint): () => number {
	const freeze = Object.freeze;
	let count = 0;
	context.mock.method(Object, 'freeze', (value: unknown) => {
		if (value && typeof value === 'object' && 'numerator' in value && value.numerator === beat
			&& 'denominator' in value && value.denominator === 1n) count++;
		return freeze(value);
	});
	return () => count;
}

test('empty annotation admission reuses the already validated project tempo geometry', context => {
	const { project } = fixture('musical');
	const reads = countExactBeat(context, 73n);
	assert.equal(validateAudioEditorProjectV17(project), true);
	assert.equal(reads(), 1);
});

test('musical annotations and labels share a prepared project tempo projector', context => {
	const { project } = fixture('musical');
	const configured = createCurrentAudioEditorProject({
		...project,
		tracks: [createLabelTrack({
			id: 'labels', labels: [createLabel({ id: 'label', anchor: 'musical', startBeat: { num: 3, den: 1 }, endBeat: { num: 5, den: 1 } })],
		})],
		sequences: [{ id: 'main-sequence', trackIds: ['labels'] }],
		timelineAnnotations: [{
			id: 'marker', sequenceId: 'main-sequence', name: 'Marker', kind: 'marker', anchor: 'musical',
			positionBeat: { num: 73, den: 1 }, color: 'blue', batchId: null, opaqueExtensions: {},
		}],
	});
	const reads = countExactBeat(context, 87n);
	assert.equal(validateAudioEditorProjectV17(configured), true);
	assert.equal(reads(), 2);
	const invalid = { ...configured, timelineAnnotations: [
		{ ...configured.timelineAnnotations[0], positionBeat: { num: 1_000_000_000_000, den: 1 } },
	] };
	assert.throws(() => validateAudioEditorProjectV17(invalid), /safe integer/u);
});
