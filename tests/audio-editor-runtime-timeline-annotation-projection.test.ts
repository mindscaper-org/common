/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import {
	compareRuntimeTimelineAnnotations,
	resolveRuntimeTimelineAnnotationProjection,
	resolveRuntimeTimelineAnnotationsInDocumentOrder,
	restoreTimelineAnnotationsFromRuntimeProjection,
	resolveRuntimeTimelineAnnotationsProjection,
	runtimeTimelineAnnotationContentRange,
	runtimeTimelineAnnotationExtent,
	type RuntimeTimelineAnnotationProject,
} from '../src/common/editor/runtime-timeline-annotation-projection.ts';
import {
	nextTimelineAnnotation, previousTimelineAnnotation,
} from '../src/common/editor/timeline-annotation-navigation.ts';
import type { TimelineAnnotationV11 } from '../src/common/editor/timeline-annotation.ts';
import type { HoldTempoMap } from '../src/common/editor/timeline-time.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const SAMPLE_RATE = 48_000;
const TEMPO_MAP: HoldTempoMap = {
	mode: 'musical',
	events: [{ beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } }],
};

test('annotation projection resolves timing, freezes transients, sorts exactly, and leaves wire order untouched', () => {
	const annotations = [
		musicalRegion('z-region', 'sequence-a', { num: 1, den: 1 }, { num: 2, den: 1 }),
		sampleMarker('b-marker', 'sequence-a', 10),
		sampleMarker('a-marker', 'sequence-a', 10),
		sampleRegion('early-region', 'sequence-a', 5, 10),
		musicalMarker('other-sequence', 'sequence-b', { num: 0, den: 1 }),
	] as const;
	const project = annotationProject(annotations);
	const persistedOrder = annotations.map(({ id }) => id);

	const projected = resolveRuntimeTimelineAnnotationsProjection(project);

	assert.deepEqual(annotations.map(({ id }) => id), persistedOrder);
	assert.deepEqual(projected.map(({ id }) => id), [
		'early-region',
		'a-marker',
		'b-marker',
		'z-region',
		'other-sequence',
	]);
	assert.equal(Object.isFrozen(projected), true);
	assert.equal(projected.every(Object.isFrozen), true);
	assert.deepEqual(
		projected.map(({ timelineStartFrame, timelineEndFrame, durationFrames }) => (
			[timelineStartFrame, timelineEndFrame, durationFrames]
		)),
		[
			[5, 10, 5],
			[10, 10, 0],
			[10, 10, 0],
			[24_000, 48_000, 24_000],
			[0, 0, 0],
		],
	);
	assert.equal(projected[3].coordinateDomain, 'resolved-samples');
	assert.equal(Object.hasOwn(projected[3], 'resolvedStartFrame'), false);
	assert.equal(Object.hasOwn(projected[3], 'resolvedEndFrame'), false);
	assert.equal(Object.hasOwn(projected[4], 'positionFrame'), false);

	const single = resolveRuntimeTimelineAnnotationProjection(project, annotations[0]);
	assert.deepEqual(single, projected.find(({ id }) => id === 'z-region'));
});

test('restoring projected annotations builds one tempo index and preserves strict wire timing', () => {
	let tempoReads = 0;
	const tempoMap: HoldTempoMap = { mode: 'musical', events: createFixtureArray(128, (index) => ({
		get beat() { tempoReads++; return { num: index, den: 1 }; }, bpm: { num: 120, den: 1 },
	})) };
	const tag = { comment: 'original' };
	const annotations = [{ ...musicalMarker('beat-marker', 'sequence', { num: 3, den: 2 }),
		opaqueExtensions: { tag } }, sampleMarker('sample-marker', 'sequence', 10)];
	const project = annotationProject(annotations, tempoMap);
	const projected = { ...project, timelineAnnotations: resolveRuntimeTimelineAnnotationsInDocumentOrder(project) };
	tempoReads = 0;
	const restored = restoreTimelineAnnotationsFromRuntimeProjection(projected);
	assert.equal(tempoReads, 128);
	assert.deepEqual(restored, annotations);
	assert.notEqual(restored[0]!.opaqueExtensions.tag, tag);
	const original = projected.timelineAnnotations[0]!;
	assert.throws(() => restoreTimelineAnnotationsFromRuntimeProjection({ ...projected, timelineAnnotations: [
		{ ...original, kind: 'marker', anchor: 'musical', positionBeat: { num: 6, den: 4 } },
	] }), /must be canonically reduced/u);
});

test('editor annotation extent follows active musical region ends and excludes other sequences', () => {
	const project = { ...annotationProject([
		sampleMarker('point', 'sequence-a', 100),
		musicalRegion('active-region', 'sequence-a', { num: 1, den: 1 }, { num: 10, den: 1 }),
		sampleMarker('other-programme', 'sequence-b', 1_000_000),
	], { mode: 'musical', events: [
		{ beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } },
		{ beat: { num: 4, den: 1 }, bpm: { num: 60, den: 1 } },
	] }, ['sequence-a', 'sequence-b']), primarySequenceId: 'sequence-a' };
	assert.equal(runtimeTimelineAnnotationExtent(project), 384_000);
	assert.equal(runtimeTimelineAnnotationExtent({}), 0);
	assert.equal(runtimeTimelineAnnotationExtent({ timelineAnnotations: [] }), 0);
});

test('editor annotation bounds avoid copying annotation records and still validate inactive timing', () => {
	let inactivePositionReads = 0;
	let copiedFields = 0;
	const inactive = createFixtureArray(1_999, (index) => ({
		...sampleMarker(`inactive-${index}`, 'sequence-b', 1_000_000 + index),
		get positionFrame() { inactivePositionReads += 1; return 1_000_000 + index; },
		get name() { copiedFields += 1; return `inactive-${index}`; },
	}));
	const active = [
		sampleMarker('first', 'sequence-a', 20),
		musicalRegion('active-region', 'sequence-a', { num: 1, den: 1 }, { num: 4, den: 1 }),
	];
	const project = {
		...annotationProject([...inactive, ...active], TEMPO_MAP, ['sequence-a', 'sequence-b']),
		primarySequenceId: 'sequence-a',
	};
	assert.deepEqual(runtimeTimelineAnnotationContentRange(project), { startFrame: 20, endFrame: 96_000 });
	assert.equal(inactivePositionReads, 1_999);
	assert.equal(copiedFields, 0);
	assert.throws(() => runtimeTimelineAnnotationContentRange({
		...project, timelineAnnotations: [...active, sampleMarker('invalid', 'sequence-b', -1)],
	}), /annotation.positionFrame/iu);
	assert.throws(() => runtimeTimelineAnnotationContentRange({
		...project, timelineAnnotations: [...active, sampleMarker('missing-owner', 'missing', 0)],
	}), /references missing sequence/iu);
});

test('sample-only annotation bounds validate tempo without building a beat index', () => {
	let eventReads = 0;
	const tempoEvents = createFixtureArray(128, (index) => ({
		beat: { num: index, den: 1 }, bpm: { num: 120, den: 1 },
	}));
	const events = new Proxy(tempoEvents, { get(target, key, receiver) {
		if (typeof key === 'string' && /^\d+$/u.test(key)) eventReads += 1;
		return Reflect.get(target, key, receiver);
	} });
	const project = annotationProject([sampleMarker('point', 'main', 400)], { mode: 'musical', events });
	for (let run = 0; run < 100; run += 1) {
		assert.deepEqual(runtimeTimelineAnnotationContentRange(project), { startFrame: 400, endFrame: 400 });
	}
	assert.ok(eventReads <= 13_100, `${eventReads} event reads for 100 sample-mode bounds`);
	const invalid = { ...tempoEvents[127]!, bpm: { num: 0, den: 1 } };
	assert.throws(() => runtimeTimelineAnnotationContentRange({
		...project, tempoMap: { mode: 'musical', events: [...tempoEvents.slice(0, -1), invalid] },
	}), /bpm must be positive/u);
});

test('the public comparator is a total order with locale-independent binary identity ties', () => {
	const project = annotationProject([
		sampleMarker('a10', 'sequence', 10),
		sampleMarker('a2', 'sequence', 10),
		sampleMarker('\u00e4', 'sequence', 10),
		sampleMarker('z', 'sequence', 10),
		sampleMarker('\u{10000}', 'sequence', 10),
		sampleMarker('\ue000', 'sequence', 10),
	]);
	const projected = project.timelineAnnotations.map((annotation) => (
		resolveRuntimeTimelineAnnotationProjection(project, annotation)
	));

	assert.deepEqual(projected.sort(compareRuntimeTimelineAnnotations).map(({ id }) => id), [
		'a10', 'a2', 'z', '\u00e4', '\u{10000}', '\ue000',
	]);
	for (const left of projected) {
		for (const right of projected) {
			const forward = Math.sign(compareRuntimeTimelineAnnotations(left, right));
			const backward = Math.sign(compareRuntimeTimelineAnnotations(right, left));
			assert.equal(forward + backward, 0);
		}
	}
});

test('projection is history-independent and rejects annotation collections beyond the wire bound', () => {
	const first = [
		sampleMarker('later', 'sequence', 20),
		sampleRegion('first', 'sequence', 0, 10),
	];
	const second = [...first].reverse();

	assert.deepEqual(
		resolveRuntimeTimelineAnnotationsProjection(annotationProject(first)),
		resolveRuntimeTimelineAnnotationsProjection(annotationProject(second)),
	);
	const overflow = createFixtureArray(4_097, (index) => (
		sampleMarker(`annotation-${String(index)}`, 'sequence', index)
	));
	assert.throws(
		() => resolveRuntimeTimelineAnnotationsProjection(annotationProject(overflow)),
		/cannot exceed 4096 annotations/iu,
	);
});

test('annotation navigation follows projected same-frame order without crossing sequence boundaries', () => {
	const annotations = resolveRuntimeTimelineAnnotationsProjection(annotationProject([
		sampleMarker('b', 'sequence-a', 10),
		sampleMarker('a', 'sequence-a', 10),
		sampleMarker('tail', 'sequence-a', 99),
		sampleMarker('other', 'sequence-b', 11),
	]));
	const inSequence = { sequenceId: 'sequence-a' };
	assert.equal(nextTimelineAnnotation(annotations, { ...inSequence, playheadFrame: 10 })?.id, 'a');
	assert.equal(previousTimelineAnnotation(annotations, { ...inSequence, playheadFrame: 10 })?.id, 'b');
	assert.equal(nextTimelineAnnotation(annotations, { ...inSequence, selectedAnnotationId: 'a' })?.id, 'b');
	assert.equal(previousTimelineAnnotation(annotations, { ...inSequence, selectedAnnotationId: 'tail' })?.id, 'b');
	assert.equal(nextTimelineAnnotation(annotations, { ...inSequence, selectedAnnotationId: 'tail' }), null);
	assert.equal(previousTimelineAnnotation(annotations, { ...inSequence, playheadFrame: 0 }), null);
	assert.throws(() => nextTimelineAnnotation(annotations, { ...inSequence, selectedAnnotationId: 'other' }), ReferenceError);
	assert.throws(() => nextTimelineAnnotation(annotations, { ...inSequence, playheadFrame: -1 }), RangeError);
	assert.throws(() => previousTimelineAnnotation(annotations, { ...inSequence, selectedAnnotationId: ' b' }), TypeError);
	assert.throws(() => nextTimelineAnnotation(annotations, { sequenceId: 'sequence-a ', playheadFrame: 10 }), TypeError);
});

test('collection projection groups annotations by sequence document order, never sequence ID collation', () => {
	const project = annotationProject([
		sampleMarker('lexical-first', 'a-sequence', 0),
		sampleMarker('document-first', 'z-sequence', 100),
	], TEMPO_MAP, ['z-sequence', 'a-sequence']);

	assert.deepEqual(
		resolveRuntimeTimelineAnnotationsProjection(project).map(({ id }) => id),
		['document-first', 'lexical-first'],
	);
});

test('comparator orders start, kind, shorter end, anchor, exact musical coordinates, then ID', () => {
	const annotations = [
		musicalRegion('musical-shifted', 'sequence', { num: 1, den: 1_000_000 }, { num: 1, den: 24_000 }),
		sampleRegion('sample-long', 'sequence', 0, 2),
		musicalMarker('musical-marker-later', 'sequence', { num: 1, den: 500_000 }),
		musicalRegion('musical-origin', 'sequence', { num: 0, den: 1 }, { num: 1, den: 24_000 }),
		sampleMarker('sample-marker', 'sequence', 0),
		sampleRegion('sample-short', 'sequence', 0, 1),
		musicalMarker('musical-marker-earlier', 'sequence', { num: 1, den: 1_000_000 }),
	];
	const project = annotationProject(annotations);
	const projected = annotations.map((annotation) => resolveRuntimeTimelineAnnotationProjection(project, annotation));

	assert.deepEqual(projected.sort(compareRuntimeTimelineAnnotations).map(({ id }) => id), [
		'sample-marker',
		'musical-marker-earlier',
		'musical-marker-later',
		'sample-short',
		'musical-origin',
		'musical-shifted',
		'sample-long',
	]);
});

test('maximum annotation and tempo maps project through one indexed timing pass', () => {
	const count = 4_096;
	const tempoMap: HoldTempoMap = {
		mode: 'musical',
		events: createFixtureArray(count, (index) => ({
			beat: { num: index, den: 1 },
			bpm: { num: index % 2 === 0 ? 120 : 90, den: 1 },
		})),
	};
	const annotations = createFixtureArray(count, (index) => (
		musicalMarker(`annotation-${String(index).padStart(4, '0')}`, 'sequence', {
			num: count - index - 1,
			den: 1,
		})
	));
	const startedAt = performance.now();
	const projected = resolveRuntimeTimelineAnnotationsProjection(annotationProject(annotations, tempoMap));
	const elapsed = performance.now() - startedAt;

	assert.equal(projected.length, count);
	assert.ok(elapsed < 750, `annotation projection took ${String(Math.round(elapsed))} ms`);
});

function annotationProject(
	timelineAnnotations: readonly TimelineAnnotationV11[],
	tempoMap: HoldTempoMap = TEMPO_MAP,
	sequenceOrder: readonly string[] = [...new Set(timelineAnnotations.map(({ sequenceId }) => sequenceId))],
): RuntimeTimelineAnnotationProject {
	return {
		sampleRate: SAMPLE_RATE,
		tempoMap,
		sequences: sequenceOrder.map((id) => ({ id })),
		timelineAnnotations,
	};
}

function common(id: string, sequenceId: string) {
	return { id, sequenceId, name: id, color: 'auto' as const, batchId: null, opaqueExtensions: {} };
}

function sampleMarker(id: string, sequenceId: string, positionFrame: number): TimelineAnnotationV11 {
	return { ...common(id, sequenceId), kind: 'marker', anchor: 'sample', positionFrame };
}

function musicalMarker(
	id: string,
	sequenceId: string,
	positionBeat: Readonly<{ num: number; den: number }>,
): TimelineAnnotationV11 {
	return { ...common(id, sequenceId), kind: 'marker', anchor: 'musical', positionBeat };
}

function sampleRegion(
	id: string,
	sequenceId: string,
	startFrame: number,
	endFrame: number,
): TimelineAnnotationV11 {
	return { ...common(id, sequenceId), kind: 'region', anchor: 'sample', startFrame, endFrame };
}

function musicalRegion(
	id: string,
	sequenceId: string,
	startBeat: Readonly<{ num: number; den: number }>,
	endBeat: Readonly<{ num: number; den: number }>,
): TimelineAnnotationV11 {
	return { ...common(id, sequenceId), kind: 'region', anchor: 'musical', startBeat, endBeat };
}

test('sorted annotation projection shares its validated sequence order', () => {
	let sequenceReads = 0;
	const sequences = createFixtureArray(128, (index) => ({
		get id() { sequenceReads += 1; return `sequence-${index}`; },
	}));
	const authored = createFixtureArray(2_000, (index) => (
		sampleMarker(`marker-${index}`, `sequence-${index % 128}`, index)
	)).reverse();
	const project = { sampleRate: SAMPLE_RATE, tempoMap: TEMPO_MAP, sequences, timelineAnnotations: authored };
	const sorted = resolveRuntimeTimelineAnnotationsProjection(project);
	assert.equal(sequenceReads, 128);
	assert.deepEqual(sorted.map(({ id }) => id), Array.from({ length: 128 }, (_, sequence) => (
		createFixtureArray(Math.floor((1_999 - sequence) / 128) + 1, (row) => `marker-${sequence + row * 128}`)
	)).flat());
	assert.equal(authored[0]?.id, 'marker-1999');
	assert.equal(authored[1_999]?.id, 'marker-0');
});
