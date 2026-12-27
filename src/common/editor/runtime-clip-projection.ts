/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	addRationals,
	beatToSampleFrame,
	type HoldTempoMap,
	type RationalInput,
	type RationalRate,
	videoFrameToSampleFrame,
} from './timeline-time.ts';
import { createIndexedBeatFrameProjector } from './indexed-tempo-projector.ts';
import { hasSequenceGeometryProjectAuthority } from './project-schema-version.ts';
import {
	resolveRuntimeTimelineAnnotationsInDocumentOrder,
	assertRuntimeTimelineAnnotationsProjectionShape,
	type RuntimeTimelineAnnotationProject,
	type RuntimeTimelineAnnotationProjection,
} from './runtime-timeline-annotation-projection.ts';

export const RUNTIME_CLIP_PROJECTION_VERSION = 2;

const RUNTIME_PROJECT_PROJECTIONS = new WeakSet<object>();
const RUNTIME_PROJECTION_CONTEXTS = new WeakSet<object>();

export interface RuntimeClipProject extends Readonly<Record<string, unknown>> {
	readonly schemaVersion?: number;
	readonly sampleRate?: number;
	readonly primarySequenceId?: string;
	readonly sequences?: readonly Readonly<Record<string, unknown>>[];
	readonly tempoMap?: HoldTempoMap;
	readonly timelineAnnotations?: readonly object[];
	readonly clips?: readonly RuntimePersistedClip[];
	readonly tracks?: readonly object[];
	readonly projectBin?: Readonly<Record<string, unknown>> & {
		readonly clips?: readonly RuntimePersistedClip[];
	};
}

export interface RuntimePersistedClip extends Readonly<Record<string, unknown>> {
	readonly id?: unknown;
	readonly kind?: unknown;
	readonly timelineStartFrame?: unknown;
	readonly durationFrames?: unknown;
	readonly sourceStartFrame?: unknown;
	readonly sourceDurationFrames?: unknown;
	readonly anchor?: unknown;
	readonly musicalStartBeat?: unknown;
	readonly musicalExtent?: unknown;
	readonly musicalDurationBeats?: unknown;
	readonly sequenceId?: unknown;
	readonly sequenceStartFrame?: unknown;
	readonly sequenceFrameCount?: unknown;
	readonly sourceInFrame?: unknown;
	readonly sourceFrameCount?: unknown;
}

interface RuntimeClipCoordinates {
	readonly timelineStartFrame: number;
	readonly timelineEndFrame: number;
	readonly durationFrames: number;
	readonly sourceStartFrame: number;
	readonly sourceEndFrame: number;
	readonly sourceDurationFrames: number;
	readonly sequenceStartFrame: number | null;
	readonly sequenceEndFrame: number | null;
}

export interface RuntimeClipProjection extends RuntimeClipCoordinates, Readonly<Record<string, unknown>> {
	readonly coordinateDomain: 'resolved-samples';
}

type ResolvedCoordinateKey = keyof RuntimeClipCoordinates | 'coordinateDomain';

/** Coordinates are replaced; the clip's identity and other owner fields survive. */
export type ResolvedRuntimeClip<Clip extends RuntimePersistedClip> = {
	[Key in keyof Clip as Key extends ResolvedCoordinateKey ? never : Key]: Clip[Key];
} & RuntimeClipProjection;

type ResolvedRuntimeLabel<Label> = Label extends { readonly anchor: 'musical' } ? {
	[Key in keyof Label as Key extends 'startFrame' | 'endFrame' | 'coordinateDomain' ? never : Key]: Label[Key];
} & Readonly<{ startFrame: number; endFrame: number; coordinateDomain: 'resolved-samples' }> : Label;

/** Only musical label coordinates change; media track ownership remains intact. */
export type ResolvedRuntimeTrack<Track> = Track extends { readonly type: 'label'; readonly labels: readonly (infer Label)[] } ? {
	[Key in keyof Track as Key extends 'labels' ? never : Key]: Track[Key];
} & Readonly<{ labels: readonly ResolvedRuntimeLabel<Label>[] }> : Track;

type ResolvedRuntimeBin<Bin extends RuntimeClipProject['projectBin']> = {
	[Key in keyof NonNullable<Bin> as Key extends 'clips' ? never : Key]: NonNullable<Bin>[Key];
} & Readonly<{ clips: readonly ResolvedRuntimeClip<NonNullable<NonNullable<Bin>['clips']>[number]>[] }>;

// Remap each declared key: Omit's Exclude<keyof Project, ...> erases named
// members when the document also carries a string index signature.
export type RuntimeProjectProjection<Project extends RuntimeClipProject> = {
	[Key in keyof Project as Key extends 'clips' | 'tracks' | 'projectBin' | 'timelineAnnotations'
		? never : Key]: Project[Key];
} & Readonly<{
	clips: readonly ResolvedRuntimeClip<NonNullable<Project['clips']>[number]>[];
	tracks: readonly ResolvedRuntimeTrack<NonNullable<Project['tracks']>[number] & object>[];
	projectBin: ResolvedRuntimeBin<Project['projectBin']>;
	timelineAnnotations?: readonly RuntimeTimelineAnnotationProjection[];
	runtimeProjectionVersion: typeof RUNTIME_CLIP_PROJECTION_VERSION;
}>;

type BeatFrameResolver = (
	beat: RationalInput,
	tempoMap: HoldTempoMap,
	sampleRate: number,
) => number;

interface RuntimeProjectionContext {
	readonly resolveBeatFrame: BeatFrameResolver;
	preparedBeatFrame(tempoMap: HoldTempoMap, sampleRate: number): ((beat: RationalInput) => number) | undefined;
	lookupSequence(id: string): Readonly<Record<string, unknown>> | undefined;
}

/**
 * Return whether a project was produced or explicitly derived from this
 * module's runtime projection. The private WeakSet makes the marker impossible
 * to forge through persisted JSON or an object spread.
 */
export function isRuntimeProjectProjection(
	value: unknown,
): value is RuntimeProjectProjection<RuntimeClipProject> {
	return Boolean(
		value
		&& typeof value === 'object'
		&& RUNTIME_PROJECT_PROJECTIONS.has(value)
		&& (value as RuntimeClipProject).runtimeProjectionVersion === RUNTIME_CLIP_PROJECTION_VERSION,
	);
}

/**
 * Register a transient derivative of an existing runtime projection.
 * Command adapters use this after adding legacy-shaped transient fields; the
 * complete resolved shape is checked before the unforgeable brand is granted.
 */
export function brandRuntimeProjectProjection<Project extends RuntimeClipProject>(project: Project): Project {
	assertRuntimeClipAndTrackProjectionShape(project);
	if (hasTimelineAnnotationCapability(project)) assertRuntimeTimelineAnnotationsProjectionShape(project);
	RUNTIME_PROJECT_PROJECTIONS.add(project);
	return project;
}

/** Resolve one persisted clip into the only timing surface runtime consumers read. */
export function resolveRuntimeClipProjection<Clip extends RuntimePersistedClip>(
	project: RuntimeClipProject,
	clip: Clip,
	context?: RuntimeProjectionContext,
): ResolvedRuntimeClip<Clip> {
	const timing = context === undefined ? undefined : internalProjectionContext(context);
	if (!project || typeof project !== 'object') throw new TypeError('A project is required for clip projection.');
	if (!clip || typeof clip !== 'object') throw new TypeError('A persisted clip is required for projection.');
	const sampleRate = positiveSafeInteger(project.sampleRate, 'project.sampleRate');
	const resolved = clip.kind === 'video' && usesFoundationCoordinates(project, clip)
		? resolveVideoCoordinates(project, clip, sampleRate, timing)
		: resolveAudioOrLegacyCoordinates(project, clip, sampleRate, timing?.resolveBeatFrame ?? directBeatFrameResolver);
	const projection: RuntimeClipProjection = Object.freeze({
		...clip,
		...resolved,
		coordinateDomain: 'resolved-samples',
	});
	return projection as ResolvedRuntimeClip<Clip>;
}

/** Resolve the timeline clip inventory through a shared timing context. */
export function resolveRuntimeTimelineClips(
	project: RuntimeClipProject,
	context = createRuntimeProjectionContext(project),
): readonly ResolvedRuntimeClip<RuntimePersistedClip>[] {
	if (!project || typeof project !== 'object') throw new TypeError('A project is required for runtime projection.');
	if (!Array.isArray(project.clips)) throw new TypeError('project.clips must be an array.');
	return Object.freeze(project.clips.map((clip) => resolveRuntimeClipProjection(project, clip, context)));
}

/** Read the duration owned by timeline clips and label tracks. */
export function resolveRuntimeTimelineExtent(project: RuntimeClipProject): number {
	const resolved = isRuntimeProjectProjection(project);
	const context = resolved ? undefined : createRuntimeProjectionContext(project);
	const clips = resolved ? project.clips : resolveRuntimeTimelineClips(project, context);
	let endFrame = 0;
	for (const clip of clips) endFrame = Math.max(endFrame, clip.timelineStartFrame + clip.durationFrames);
	for (const value of Array.isArray(project.tracks) ? project.tracks : []) {
		const track = value as Readonly<{ type?: string; labels?: readonly Readonly<{ endFrame: number }>[] }>;
		if (track.type !== 'label') continue;
		const { labels } = context ? resolveRuntimeTrackProjection(project, track, context.resolveBeatFrame) : track;
		for (const label of labels || []) endFrame = Math.max(endFrame, label.endFrame);
	}
	return endFrame;
}

/** Clone a document into a transient runtime-only project projection. */
export function resolveRuntimeProjectProjection<Project extends RuntimeClipProject>(
	project: Project,
	playbackSpeedForClip?: (clip: RuntimeClipProjection, sampleRate: number) => number | undefined,
): RuntimeProjectProjection<Project> {
	if (!project || typeof project !== 'object') throw new TypeError('A project is required for runtime projection.');
	if (!Array.isArray(project.clips)) throw new TypeError('project.clips must be an array.');
	const context = createRuntimeProjectionContext(project);
	const projection = {
		...project,
		clips: resolveRuntimeTimelineClips(project, context),
		tracks: Object.freeze((Array.isArray(project.tracks) ? project.tracks : []).map((track) => (
			resolveRuntimeTrackProjection(project, track, context.resolveBeatFrame)
		))),
		projectBin: Object.freeze({
			...(project.projectBin ?? {}),
			clips: Object.freeze((Array.isArray(project.projectBin?.clips) ? project.projectBin.clips : [])
				.map((clip) => resolveRuntimeClipProjection(project, clip, context))),
		}),
		...(hasTimelineAnnotationCapability(project) ? {
			timelineAnnotations: resolveRuntimeTimelineAnnotationsInDocumentOrder(
				project as unknown as RuntimeTimelineAnnotationProject, context.preparedBeatFrame,
			),
		} : {}),
		runtimeProjectionVersion: RUNTIME_CLIP_PROJECTION_VERSION,
	};
	if (playbackSpeedForClip) {
		const { clips, sampleRate } = projection;
		let adjustedClips: Array<typeof clips[number]> | undefined;
		for (let index = 0; index < clips.length; index += 1) {
			const clip = clips[index]!;
			const speedRatio = playbackSpeedForClip(clip, sampleRate!);
			if (speedRatio === undefined) continue;
			if (!Number.isFinite(speedRatio) || speedRatio <= 0) throw new RangeError('Invalid playback speed for a resolved clip.');
			if (speedRatio === clip.speedRatio) continue;
			adjustedClips ??= [...clips];
			adjustedClips[index] = Object.freeze({ ...clip, speedRatio });
		}
		if (adjustedClips) projection.clips = Object.freeze(adjustedClips);
	}
	Object.freeze(projection);
	// The annotation projector already validated the timing for these new rows.
	assertRuntimeClipAndTrackProjectionShape(projection);
	RUNTIME_PROJECT_PROJECTIONS.add(projection);
	return projection as RuntimeProjectProjection<Project>;
}

function assertRuntimeClipAndTrackProjectionShape(project: RuntimeClipProject): void {
	if (project.runtimeProjectionVersion !== RUNTIME_CLIP_PROJECTION_VERSION) {
		throw new TypeError('A resolved runtime projection requires the exact projection version.');
	}
	if (!Array.isArray(project.clips) || !project.clips.every(isResolvedRuntimeClip)) {
		throw new TypeError('A resolved runtime projection requires resolved timeline clips.');
	}
	const projectBin = project.projectBin;
	if (!projectBin || typeof projectBin !== 'object' || !Array.isArray(projectBin.clips)
		|| !projectBin.clips.every(isResolvedRuntimeClip)) {
		throw new TypeError('A resolved runtime projection requires resolved Project Bin clips.');
	}
	if (!Array.isArray(project.tracks)) {
		throw new TypeError('A resolved runtime projection requires projected tracks.');
	}
	for (const track of project.tracks) {
		const candidate = track as Readonly<Record<string, unknown>>;
		if (candidate.type !== 'label' || !Array.isArray(candidate.labels)) continue;
		for (const value of candidate.labels) {
			if (!value || typeof value !== 'object' || Array.isArray(value)) {
				throw new TypeError('A resolved runtime projection requires projected labels.');
			}
			const label = value as Readonly<Record<string, unknown>>;
			if (label.anchor === 'musical' && (
				label.coordinateDomain !== 'resolved-samples'
				|| !Number.isSafeInteger(label.startFrame)
				|| !Number.isSafeInteger(label.endFrame)
			)) {
				throw new TypeError('A resolved runtime projection requires resolved musical labels.');
			}
		}
	}
}

function hasTimelineAnnotationCapability(
	project: RuntimeClipProject,
): project is RuntimeClipProject & RuntimeTimelineAnnotationProject {
	return Object.hasOwn(project, 'timelineAnnotations');
}

function isResolvedRuntimeClip(value: RuntimePersistedClip): boolean {
	const clip = value as Readonly<Record<string, unknown>>;
	return clip.coordinateDomain === 'resolved-samples'
		&& Number.isSafeInteger(clip.timelineStartFrame)
		&& Number.isSafeInteger(clip.timelineEndFrame)
		&& Number.isSafeInteger(clip.durationFrames)
		&& Number(clip.durationFrames) > 0
		&& Number.isSafeInteger(clip.sourceStartFrame)
		&& Number.isSafeInteger(clip.sourceEndFrame)
		&& Number.isSafeInteger(clip.sourceDurationFrames)
		&& Number(clip.sourceDurationFrames) > 0;
}

/** Resolve one selected track without projecting unrelated clip or annotation state. */
export function resolveRuntimeTrackProjection<Track extends object>(
	project: RuntimeClipProject,
	value: Track,
	resolveBeatFrame: BeatFrameResolver = beatToSampleFrame,
): ResolvedRuntimeTrack<Track> {
	const track = value as Readonly<Record<string, unknown>>;
	if (track.type !== 'label' || !Array.isArray(track.labels)) return track as ResolvedRuntimeTrack<Track>;
	const sampleRate = positiveSafeInteger(project.sampleRate, 'project.sampleRate');
	return Object.freeze({
		...track,
		labels: Object.freeze(track.labels.map((value) => {
			if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('A label must be an object.');
			const label = value as Readonly<Record<string, unknown>>;
			if (label.anchor !== 'musical') return label;
			if (!project.tempoMap) throw new TypeError('A musical label requires project.tempoMap.');
			return Object.freeze({
				...label,
				startFrame: resolveBeatFrame(rationalInput(label.startBeat, 'label.startBeat'), project.tempoMap, sampleRate),
				endFrame: resolveBeatFrame(rationalInput(label.endBeat, 'label.endBeat'), project.tempoMap, sampleRate),
				coordinateDomain: 'resolved-samples',
			});
		})),
	}) as ResolvedRuntimeTrack<Track>;
}

function usesFoundationCoordinates(project: RuntimeClipProject, clip: RuntimePersistedClip): boolean {
	return hasSequenceGeometryProjectAuthority(project)
		|| clip.sequenceStartFrame !== undefined
		|| clip.sourceInFrame !== undefined;
}

function resolveAudioOrLegacyCoordinates(
	project: RuntimeClipProject,
	clip: RuntimePersistedClip,
	sampleRate: number,
	resolveBeatFrame: BeatFrameResolver,
): RuntimeClipCoordinates {
	let timelineStartFrame: number;
	let timelineEndFrame: number;
	if (clip.anchor === 'musical') {
		if (!project.tempoMap) throw new TypeError('A musical clip requires project.tempoMap.');
		const startBeat = rationalInput(clip.musicalStartBeat, 'clip.musicalStartBeat');
		timelineStartFrame = resolveBeatFrame(startBeat, project.tempoMap, sampleRate);
		if (clip.musicalExtent === 'beat') {
			const durationBeat = rationalInput(clip.musicalDurationBeats, 'clip.musicalDurationBeats');
			timelineEndFrame = resolveBeatFrame(addRationals(startBeat, durationBeat), project.tempoMap, sampleRate);
		} else if (clip.musicalExtent === 'fixedSamples') {
			timelineEndFrame = safeAdd(
				timelineStartFrame,
				positiveSafeInteger(clip.durationFrames, 'clip.durationFrames'),
				'clip timeline range',
			);
		} else {
			throw new RangeError('A musical clip requires beat or fixedSamples extent semantics.');
		}
	} else {
		timelineStartFrame = nonNegativeSafeInteger(clip.timelineStartFrame, 'clip.timelineStartFrame');
		timelineEndFrame = safeAdd(
			timelineStartFrame,
			positiveSafeInteger(clip.durationFrames, 'clip.durationFrames'),
			'clip timeline range',
		);
	}
	const sourceStartFrame = nonNegativeSafeInteger(clip.sourceStartFrame, 'clip.sourceStartFrame');
	const sourceDurationFrames = positiveSafeInteger(
		clip.sourceDurationFrames ?? clip.durationFrames,
		'clip.sourceDurationFrames',
	);
	return Object.freeze({
		timelineStartFrame,
		timelineEndFrame,
		durationFrames: timelineEndFrame - timelineStartFrame,
		sourceStartFrame,
		sourceEndFrame: safeAdd(sourceStartFrame, sourceDurationFrames, 'clip source range'),
		sourceDurationFrames,
		sequenceStartFrame: null,
		sequenceEndFrame: null,
	});
}

function directBeatFrameResolver(
	beat: RationalInput,
	tempoMap: HoldTempoMap,
	sampleRate: number,
): number {
	return beatToSampleFrame(beat, tempoMap, sampleRate, 'point');
}

export function createRuntimeProjectionContext(project: RuntimeClipProject): RuntimeProjectionContext {
	let indexed: { tempoMap: HoldTempoMap; sampleRate: number; projectBeat: (beat: RationalInput) => number } | undefined;
	let sequencesById: Map<unknown, Readonly<Record<string, unknown>>> | undefined;
	let nextSequence = 0;
	const preparedBeatFrame = (tempoMap: HoldTempoMap, sampleRate: number) =>
		indexed?.tempoMap === tempoMap && indexed.sampleRate === sampleRate ? indexed.projectBeat : undefined;
	const context = Object.freeze({
		preparedBeatFrame,
		resolveBeatFrame: (beat: RationalInput, tempoMap: HoldTempoMap, sampleRate: number): number => {
			const prepared = preparedBeatFrame(tempoMap, sampleRate);
			if (prepared) return prepared(beat);
			const projectBeat = createIndexedBeatFrameProjector(tempoMap, sampleRate);
			indexed = { tempoMap, sampleRate, projectBeat };
			return projectBeat(beat);
		},
		lookupSequence(id: string): Readonly<Record<string, unknown>> | undefined {
			const byId = sequencesById ??= new Map();
			const known = byId.get(id);
			if (known) return known;
			const sequences = project.sequences;
			while (sequences && nextSequence < sequences.length) {
				const sequence = sequences[nextSequence++]!;
				const key = sequence.id;
				if (!byId.has(key)) byId.set(key, sequence);
				if (key === id) return sequence;
			}
			return undefined;
		},
	});
	RUNTIME_PROJECTION_CONTEXTS.add(context);
	return context;
}

function internalProjectionContext(context: RuntimeProjectionContext): RuntimeProjectionContext {
	if (!RUNTIME_PROJECTION_CONTEXTS.has(context)) {
		throw new TypeError('A runtime projection context must be created by this module.');
	}
	return context;
}

function resolveVideoCoordinates(
	project: RuntimeClipProject,
	clip: RuntimePersistedClip,
	sampleRate: number,
	context?: RuntimeProjectionContext,
): RuntimeClipCoordinates {
	const sequence = projectSequence(project, String(clip.sequenceId ?? project.primarySequenceId ?? ''), context);
	const rate = rationalRate(sequence.rate, 'sequence.rate');
	const sequenceStartFrame = nonNegativeSafeInteger(clip.sequenceStartFrame, 'clip.sequenceStartFrame');
	const sequenceFrameCount = positiveSafeInteger(clip.sequenceFrameCount, 'clip.sequenceFrameCount');
	const sequenceEndFrame = safeAdd(sequenceStartFrame, sequenceFrameCount, 'clip sequence range');
	const timelineStartFrame = videoFrameToSampleFrame(sequenceStartFrame, rate, sampleRate, 'point');
	const timelineEndFrame = videoFrameToSampleFrame(sequenceEndFrame, rate, sampleRate, 'point');
	const sourceStartFrame = nonNegativeSafeInteger(clip.sourceInFrame, 'clip.sourceInFrame');
	const sourceDurationFrames = positiveSafeInteger(clip.sourceFrameCount, 'clip.sourceFrameCount');
	return Object.freeze({
		timelineStartFrame,
		timelineEndFrame,
		durationFrames: timelineEndFrame - timelineStartFrame,
		sourceStartFrame,
		sourceEndFrame: safeAdd(sourceStartFrame, sourceDurationFrames, 'clip source range'),
		sourceDurationFrames,
		sequenceStartFrame,
		sequenceEndFrame,
	});
}

function projectSequence(
	project: RuntimeClipProject,
	sequenceId: string,
	context?: RuntimeProjectionContext,
): Readonly<Record<string, unknown>> {
	if (!sequenceId) throw new TypeError('A video clip requires a sequenceId.');
	const sequence = context ? context.lookupSequence(sequenceId) : project.sequences?.find((candidate) => candidate.id === sequenceId);
	if (!sequence) throw new ReferenceError(`Video clip sequence ${sequenceId} is missing.`);
	return sequence;
}

function rationalInput(value: unknown, name: string): RationalInput {
	if (typeof value === 'number') return value;
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name} is required.`);
	const candidate = value as Readonly<Record<string, unknown>>;
	return { num: safeInteger(candidate.num, `${name}.num`), den: nonZeroSafeInteger(candidate.den, `${name}.den`) };
}

function rationalRate(value: unknown, name: string): RationalRate {
	const rational = rationalInput(value, name);
	if (typeof rational === 'number') throw new TypeError(`${name} must be a rational object.`);
	if (rational.num <= 0 || rational.den <= 0) throw new RangeError(`${name} must be positive.`);
	return rational;
}

function safeAdd(left: number, right: number, name: string): number {
	const result = left + right;
	if (!Number.isSafeInteger(result)) throw new RangeError(`${name} exceeds the safe integer domain.`);
	return result;
}

function safeInteger(value: unknown, name: string): number {
	if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer.`);
	return value as number;
}

function nonNegativeSafeInteger(value: unknown, name: string): number {
	const result = safeInteger(value, name);
	if (result < 0) throw new RangeError(`${name} must be non-negative.`);
	return result;
}

function positiveSafeInteger(value: unknown, name: string): number {
	const result = safeInteger(value, name);
	if (result <= 0) throw new RangeError(`${name} must be positive.`);
	return result;
}

function nonZeroSafeInteger(value: unknown, name: string): number {
	const result = safeInteger(value, name);
	if (!result) throw new RangeError(`${name} cannot be zero.`);
	return result;
}
