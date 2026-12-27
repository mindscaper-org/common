/* SPDX-License-Identifier: AGPL-3.0-only */

import { createIndexedBeatFrameProjector } from './indexed-tempo-projector.ts';
import {
	AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS,
	createTimelineAnnotationsV11,
	type TimelineAnnotationCommonV11,
	type TimelineAnnotationV11,
} from './timeline-annotation.ts';
import {
	beatToSampleFrame,
	compareRationals,
	type HoldTempoMap,
	type RationalInput,
} from './timeline-time.ts';

export interface RuntimeTimelineAnnotationProject extends Readonly<Record<string, unknown>> {
	readonly sampleRate: number;
	readonly tempoMap: HoldTempoMap;
	readonly sequences: readonly Readonly<{ readonly id: unknown }>[];
	readonly timelineAnnotations: readonly TimelineAnnotationV11[];
}

export type RuntimeTimelineAnnotationProjection = TimelineAnnotationV11 & Readonly<{
	timelineStartFrame: number;
	timelineEndFrame: number;
	durationFrames: number;
	coordinateDomain: 'resolved-samples';
}>;

type AnnotationTiming<Annotation extends TimelineAnnotationV11 = TimelineAnnotationV11> =
	Annotation extends TimelineAnnotationV11 ? Omit<Annotation, Exclude<keyof TimelineAnnotationCommonV11, 'sequenceId'>> : never;

type BeatFrameResolver = (beat: RationalInput) => number;
type PreparedBeatFrame = (tempoMap: HoldTempoMap, sampleRate: number) => BeatFrameResolver | undefined;

/** Editing bounds include annotations in the active programme without extending rendered media. */
export function runtimeTimelineAnnotationExtent(project: object | null | undefined): number {
	return runtimeTimelineAnnotationContentRange(project)?.endFrame ?? 0;
}

/** Read the playback bound from annotations already resolved by the runtime projector. */
export function resolvedTimelineAnnotationExtent(annotations: readonly RuntimeTimelineAnnotationProjection[] | undefined, owner: unknown): number {
	let endFrame = 0;
	for (const annotation of annotations ?? []) {
		if (typeof owner === 'string' && annotation.sequenceId !== owner) continue;
		endFrame = Math.max(endFrame, annotation.timelineEndFrame);
	}
	return endFrame;
}

/** Both selection edges follow the same active programme and owning timing projection. */
export function runtimeTimelineAnnotationContentRange(project: object | null | undefined): Readonly<{ startFrame: number; endFrame: number }> | null {
	if (!project || !('timelineAnnotations' in project) || project.timelineAnnotations === undefined) return null;
	if (!Array.isArray(project.timelineAnnotations)) throw new TypeError('project.timelineAnnotations must be an array.');
	if (project.timelineAnnotations.length === 0) return null;
	const owner = 'primarySequenceId' in project ? project.primarySequenceId : undefined;
	const annotationProject = project as RuntimeTimelineAnnotationProject;
	const { resolveBeatFrame } = collectionProjectionContext(annotationProject);
	let startFrame = Number.POSITIVE_INFINITY, endFrame = 0;
	for (const annotation of annotationProject.timelineAnnotations) resolveAnnotation(annotation, resolveBeatFrame, include);

	function include(annotation: TimelineAnnotationV11, start: number, end: number): void {
		if (typeof owner === 'string' && annotation.sequenceId !== owner) return;
		startFrame = Math.min(startFrame, start);
		endFrame = Math.max(endFrame, end);
	}
	return startFrame === Infinity ? null : { startFrame, endFrame };
}

/** Resolve one annotation without introducing a second runtime timing authority. */
export function resolveRuntimeTimelineAnnotationProjection(
	project: RuntimeTimelineAnnotationProject,
	annotation: TimelineAnnotationV11,
): RuntimeTimelineAnnotationProjection {
	return resolveAnnotation(annotation, annotationBeatFrameResolver(project, annotation?.anchor !== 'sample'), projectedAnnotation);
}

/** Resolve and deterministically sort a transient annotation view. Persisted order is never changed. */
export function resolveRuntimeTimelineAnnotationsProjection(
	project: RuntimeTimelineAnnotationProject,
): readonly RuntimeTimelineAnnotationProjection[] {
	const { sequenceOrder, resolveBeatFrame } = collectionProjectionContext(project);
	return Object.freeze(projectAnnotationRows(project, resolveBeatFrame).sort((left, right) => (
		sequenceIndex(sequenceOrder, left.sequenceId) - sequenceIndex(sequenceOrder, right.sequenceId)
			|| compareRuntimeTimelineAnnotations(left, right)
	)));
}

/** Resolve the command-facing annotation view without changing persisted document order. */
export function resolveRuntimeTimelineAnnotationsInDocumentOrder(
	project: RuntimeTimelineAnnotationProject,
	preparedBeatFrame?: PreparedBeatFrame,
): readonly RuntimeTimelineAnnotationProjection[] {
	const { resolveBeatFrame } = collectionProjectionContext(project, project.timelineAnnotations, preparedBeatFrame);
	return Object.freeze(projectAnnotationRows(project, resolveBeatFrame));
}

function projectAnnotationRows(project: RuntimeTimelineAnnotationProject, resolveBeatFrame: BeatFrameResolver) {
	return project.timelineAnnotations.map(annotation => resolveAnnotation(annotation, resolveBeatFrame, projectedAnnotation));
}

function collectionProjectionContext(
	project: RuntimeTimelineAnnotationProject,
	annotations: readonly AnnotationTiming[] = project.timelineAnnotations,
	preparedBeatFrame?: PreparedBeatFrame,
) {
	if (!project || typeof project !== 'object') throw new TypeError('An annotation project is required.');
	if (!Array.isArray(annotations)) {
		throw new TypeError('project.timelineAnnotations must be an array.');
	}
	if (annotations.length > AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS.maximumAnnotations) {
		throw new RangeError(
			`project.timelineAnnotations cannot exceed ${String(AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS.maximumAnnotations)} annotations.`,
		);
	}
	const sequenceOrder = projectSequenceOrder(project);
	let needsBeatProjection = false;
	for (const annotation of annotations) {
		sequenceIndex(sequenceOrder, annotation.sequenceId);
		needsBeatProjection ||= annotation.anchor !== 'sample';
	}
	return { sequenceOrder, resolveBeatFrame: annotationBeatFrameResolver(project, needsBeatProjection, preparedBeatFrame) };
}

/**
 * Restore the authoritative wire collection only from a complete resolved
 * projection. The four transient fields are the only properties removed.
 */
export function restoreTimelineAnnotationsFromRuntimeProjection(
	project: RuntimeTimelineAnnotationProject,
): readonly TimelineAnnotationV11[] {
	if (!Array.isArray(project.timelineAnnotations)) {
		throw new TypeError('project.timelineAnnotations must be an array.');
	}
	const candidates = persistedCandidates(project.timelineAnnotations);
	return createTimelineAnnotationsV11(candidates, collectionContext(project), { requireCanonicalCoordinates: true });
}

/** Validate the complete derived timing shape without re-running linear tempo scans. */
export function assertRuntimeTimelineAnnotationsProjectionShape(
	project: RuntimeTimelineAnnotationProject,
): void {
	if (!Array.isArray(project.timelineAnnotations)) {
		throw new TypeError('project.timelineAnnotations must be an array.');
	}
	const annotations = project.timelineAnnotations;
	const authoredTiming = annotations.map(ownAnnotationTiming);
	const { resolveBeatFrame } = collectionProjectionContext({ ...project }, authoredTiming);
	let index = 0;
	for (const timing of authoredTiming) resolveAnnotation(timing, resolveBeatFrame, assertMatchingProjection);

	function assertMatchingProjection(_annotation: AnnotationTiming, start: number, end: number, duration: number): void {
		const actual = annotations[index++] as RuntimeTimelineAnnotationProjection;
		if (actual.coordinateDomain !== 'resolved-samples' || actual.timelineStartFrame !== start
			|| actual.timelineEndFrame !== end || actual.durationFrames !== duration) {
			throw new TypeError('A resolved runtime projection requires resolved timeline annotations.');
		}
	}
}

function ownAnnotationTiming(annotation: TimelineAnnotationV11): AnnotationTiming {
	const kind = own('kind'), anchor = own('anchor');
	const timing: Record<string, unknown> = { sequenceId: own('sequenceId'), kind, anchor };
	if (kind === 'marker') {
		const position = anchor === 'sample' ? 'positionFrame' : 'positionBeat';
		timing[position] = own(position);
	} else if (anchor === 'sample') {
		timing.startFrame = own('startFrame');
		timing.endFrame = own('endFrame');
	} else {
		timing.startBeat = own('startBeat');
		timing.endBeat = own('endBeat');
	}
	return timing as AnnotationTiming;

	function own(key: string): unknown {
		return annotation && Object.prototype.propertyIsEnumerable.call(annotation, key)
			? Reflect.get(annotation, key) as unknown : undefined;
	}
}

/**
 * Compare projected annotations by timing semantics, then stable ID.
 * Relational string comparison is deliberately binary and never locale-aware.
 */
export function compareRuntimeTimelineAnnotations(
	left: RuntimeTimelineAnnotationProjection,
	right: RuntimeTimelineAnnotationProjection,
): number {
	return integerCompare(left.timelineStartFrame, right.timelineStartFrame)
		|| kindCompare(left, right)
		|| integerCompare(left.timelineEndFrame, right.timelineEndFrame)
		|| anchorCompare(left, right)
		|| authoritativeMusicalCompare(left, right)
		|| binaryCompare(left.id, right.id);
}

function kindCompare(
	left: RuntimeTimelineAnnotationProjection,
	right: RuntimeTimelineAnnotationProjection,
): -1 | 0 | 1 {
	return left.kind === right.kind ? 0 : left.kind === 'marker' ? -1 : 1;
}

function anchorCompare(
	left: RuntimeTimelineAnnotationProjection,
	right: RuntimeTimelineAnnotationProjection,
): -1 | 0 | 1 {
	return left.anchor === right.anchor ? 0 : left.anchor === 'sample' ? -1 : 1;
}

function authoritativeMusicalCompare(
	left: RuntimeTimelineAnnotationProjection,
	right: RuntimeTimelineAnnotationProjection,
): -1 | 0 | 1 {
	if (left.anchor !== 'musical' || right.anchor !== 'musical' || left.kind !== right.kind) return 0;
	if (left.kind === 'marker' && right.kind === 'marker') {
		return compareRationals(left.positionBeat, right.positionBeat);
	}
	if (left.kind === 'region' && right.kind === 'region') {
		return compareRationals(left.startBeat, right.startBeat)
			|| compareRationals(left.endBeat, right.endBeat);
	}
	return 0;
}

function annotationBeatFrameResolver(
	project: RuntimeTimelineAnnotationProject,
	needsBeatProjection: boolean,
	preparedBeatFrame?: PreparedBeatFrame,
): BeatFrameResolver {
	if (!project || typeof project !== 'object') throw new TypeError('An annotation project is required.');
	const sampleRate = positiveSafeInteger(project.sampleRate, 'project.sampleRate');
	if (!project.tempoMap || typeof project.tempoMap !== 'object') {
		throw new TypeError('project.tempoMap is required for annotation projection.');
	}
	const { tempoMap } = project;
	const prepared = preparedBeatFrame?.(tempoMap, sampleRate);
	if (prepared) return prepared;
	if (needsBeatProjection) return createIndexedBeatFrameProjector(tempoMap, sampleRate);
	// Keep the same tempo admission for sample-only queries without building the index.
	beatToSampleFrame(0, tempoMap, sampleRate, 'point');
	return beat => beatToSampleFrame(beat, tempoMap, sampleRate, 'point');
}

function collectionContext(project: RuntimeTimelineAnnotationProject) {
	return {
		tempoMap: project.tempoMap,
		sampleRate: project.sampleRate,
		sequenceIds: [...projectSequenceOrder(project).keys()],
	};
}

function persistedCandidates(
	annotations: readonly object[],
): readonly Record<string, unknown>[] {
	return annotations.map((annotation) => {
		const candidate = { ...annotation } as Record<string, unknown>;
		delete candidate.timelineStartFrame;
		delete candidate.timelineEndFrame;
		delete candidate.durationFrames;
		delete candidate.coordinateDomain;
		return candidate;
	});
}

function resolveAnnotation<Annotation extends AnnotationTiming, Result>(
	annotation: Annotation,
	resolveBeatFrame: BeatFrameResolver,
	read: (annotation: Annotation, startFrame: number, endFrame: number, durationFrames: number) => Result,
): Result {
	if (!annotation || typeof annotation !== 'object') throw new TypeError('A timeline annotation is required.');
	let timelineStartFrame: number;
	let timelineEndFrame: number;
	if (annotation.kind === 'marker' && annotation.anchor === 'sample') {
		timelineStartFrame = nonNegativeSafeInteger(annotation.positionFrame, 'annotation.positionFrame');
		timelineEndFrame = timelineStartFrame;
	} else if (annotation.kind === 'marker') {
		timelineStartFrame = nonNegativeSafeInteger(
			resolveBeatFrame(annotation.positionBeat),
			'projected annotation position',
		);
		timelineEndFrame = timelineStartFrame;
	} else if (annotation.anchor === 'sample') {
		timelineStartFrame = nonNegativeSafeInteger(annotation.startFrame, 'annotation.startFrame');
		timelineEndFrame = nonNegativeSafeInteger(annotation.endFrame, 'annotation.endFrame');
	} else {
		timelineStartFrame = nonNegativeSafeInteger(
			resolveBeatFrame(annotation.startBeat),
			'projected annotation start',
		);
		timelineEndFrame = nonNegativeSafeInteger(
			resolveBeatFrame(annotation.endBeat),
			'projected annotation end',
		);
	}
	const durationFrames = timelineEndFrame - timelineStartFrame;
	if (!Number.isSafeInteger(durationFrames) || durationFrames < 0) {
		throw new RangeError('A projected annotation must have a non-negative safe duration.');
	}
	if (annotation.kind === 'region' && durationFrames === 0) {
		throw new RangeError('A projected annotation region must have a positive duration.');
	}
	return read(annotation, timelineStartFrame, timelineEndFrame, durationFrames);
}

function projectedAnnotation(
	annotation: TimelineAnnotationV11,
	timelineStartFrame: number,
	timelineEndFrame: number,
	durationFrames: number,
): RuntimeTimelineAnnotationProjection {
	return Object.freeze({
		...annotation,
		timelineStartFrame,
		timelineEndFrame,
		durationFrames,
		coordinateDomain: 'resolved-samples',
	});
}

function projectSequenceOrder(project: RuntimeTimelineAnnotationProject): ReadonlyMap<string, number> {
	if (!Array.isArray(project.sequences)) throw new TypeError('project.sequences must be an array.');
	const order = new Map<string, number>();
	for (const [index, sequence] of project.sequences.entries()) {
		const id = stableId(sequence?.id, `project.sequences[${String(index)}].id`);
		if (order.has(id)) throw new RangeError(`project.sequences contains duplicate sequence ID: ${id}.`);
		order.set(id, index);
	}
	return order;
}

function sequenceIndex(order: ReadonlyMap<string, number>, sequenceId: string): number {
	const index = order.get(sequenceId);
	if (index === undefined) throw new ReferenceError(`Timeline annotation references missing sequence ${sequenceId}.`);
	return index;
}

function integerCompare(left: number, right: number): -1 | 0 | 1 {
	return left < right ? -1 : left > right ? 1 : 0;
}

function binaryCompare(left: string, right: string): -1 | 0 | 1 {
	return left < right ? -1 : left > right ? 1 : 0;
}

function stableId(value: unknown, name: string): string {
	if (typeof value !== 'string' || !value.length || value !== value.trim()) {
		throw new TypeError(`${name} must be a canonical non-empty string.`);
	}
	return value;
}

function nonNegativeSafeInteger(value: unknown, name: string): number {
	if (!Number.isSafeInteger(value) || Number(value) < 0) {
		throw new RangeError(`${name} must be a non-negative safe integer.`);
	}
	return Number(value);
}

function positiveSafeInteger(value: unknown, name: string): number {
	if (!Number.isSafeInteger(value) || Number(value) <= 0) {
		throw new RangeError(`${name} must be a positive safe integer.`);
	}
	return Number(value);
}
