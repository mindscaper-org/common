/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	SOURCE_MONITOR_NO_MARKS,
	bindSourceMonitorClock,
	clampSourceFrame,
	markSourceIn,
	markSourceOut,
	normalizeSourceMonitorMarks,
	resolveSourceMonitorPoints,
	stepSourceFrame,
	type SourceMonitorMarks,
	type SourceMonitorPoints,
} from '../../../source-monitor-model.ts';
import { normalizeSourceFrameRate } from '../../../sequence-timecode.ts';
import type { RationalRate } from '../../../timeline-time.ts';
import { videoTimingRegistryToken } from '../../../video-source-time.ts';
import { isCurrentAssertion, type EditorControllerLifetime, type EditorProjectGeneration, type EditorProjectToken } from '../../shared/lifecycle.ts';
import { isSafeIntegerInRange } from '../../../../foundation/safe-integer-range.ts';
import { isNonArrayObject } from '../../../../foundation/non-array-object.ts';

/**
 * The source monitor: one video source open on its own frame grid.
 *
 * Which source is open, where its playhead sits, and what is marked are working
 * choices rather than facts about the document, so they live here beside edit
 * targeting and folder selection and are never persisted. Reopening a project
 * owes the user no scrub position.
 *
 * Source identity follows the live document. An immutable command generation
 * can retain the resolved source while its playhead and marks change.
 */

type DataRecord = Readonly<Record<string, unknown>>;

export interface SourceMonitorServiceDependencies {
	readonly lifetime: Pick<EditorControllerLifetime, 'assertActive'>;
	readonly projectGeneration?: Pick<EditorProjectGeneration, 'capture' | 'assertCurrent'>;
	/** The command projection: the same document every edit resolves against. */
	getProject(): DataRecord;
	readonly immutableProjectGenerations?: boolean;
	publishProjectState(): void;
}

export interface SourceMonitorView {
	/** Changes only when an explicit open begins a new stopped viewing session. */
	readonly openRevision: number;
	readonly binItemId: string | null;
	readonly sourceId: string | null;
	readonly sourceName: string | null;
	readonly frameRate: RationalRate | null;
	readonly sourceFrameCount: number;
	readonly positionFrame: number;
	readonly markIn: number | null;
	readonly markOut: number | null;
	readonly timecodeLabel: string | null;
	/** Where a media element's clock goes to show this frame. */
	readonly mediaSeconds: number;
}

export interface SourceMonitorOpenOptions {
	readonly positionFrame?: number | null;
	readonly markIn?: number | null;
	readonly markOut?: number | null;
}

export interface SourceMonitorService {
	view(): SourceMonitorView;
	open(binItemId: string, options?: SourceMonitorOpenOptions): SourceMonitorView;
	openSource(sourceId: string, options?: SourceMonitorOpenOptions): SourceMonitorView;
	close(): SourceMonitorView;
	seek(frame: number): SourceMonitorView;
	seekMediaTime(seconds: number): SourceMonitorView;
	step(frameDelta: number): SourceMonitorView;
	markIn(frame?: number | null): SourceMonitorView;
	markOut(frame?: number | null): SourceMonitorView;
	clearMarks(): SourceMonitorView;
	/** The source points an edit from this bin item reads, or null for another item. */
	points(binItemId: string | null, sequencePointCount: number): SourceMonitorPoints | null;
}

const EMPTY_VIEW: SourceMonitorView = Object.freeze({
	openRevision: 0,
	binItemId: null,
	sourceId: null,
	sourceName: null,
	frameRate: null,
	sourceFrameCount: 0,
	positionFrame: 0,
	markIn: null,
	markOut: null,
	timecodeLabel: null,
	mediaSeconds: 0,
});

interface OpenSource {
	readonly source: DataRecord;
	readonly sourceFrameCount: number;
	readonly binItemId: string | null;
}

export function createSourceMonitorService(
	dependencies: SourceMonitorServiceDependencies,
): Readonly<SourceMonitorService> {
	let binItemId: string | null = null;
	let sourceId: string | null = null;
	let projectId: unknown;
	let projectToken: EditorProjectToken | null = null;
	let positionFrame = 0;
	let openRevision = 0;
	let marks: SourceMonitorMarks = SOURCE_MONITOR_NO_MARKS;
	let binding: Readonly<{ sources: readonly unknown[]; id: string; source: DataRecord | null }> | null = null;
	let binBinding: Readonly<{ clips: readonly unknown[]; itemId: string; sourceId: string; present: boolean }> | null = null;
	let clockBinding: Readonly<{
		source: DataRecord;
		registryToken: Readonly<object>;
		rate: RationalRate;
		clock: ReturnType<typeof bindSourceMonitorClock>;
	}> | null = null;

	function sourceClock({ source, sourceFrameCount }: OpenSource) {
		const registryToken = videoTimingRegistryToken();
		if (clockBinding?.source === source && clockBinding.registryToken === registryToken) return clockBinding;
		const rate = normalizeSourceFrameRate(source.frameRate);
		const clock = bindSourceMonitorClock(rate, sourceFrameCount, source);
		const resolved = { source, registryToken, rate, clock };
		if (dependencies.immutableProjectGenerations) clockBinding = resolved;
		return resolved;
	}

	function findVideoSource(project: DataRecord, id: string): DataRecord | null {
		const inventory = project.sources;
		if (!Array.isArray(inventory)) { binding = null; return null; }
		const sources: readonly unknown[] = inventory;
		if (binding?.sources === sources && binding.id === id) return binding.source;
		const source = sources.find((candidate): candidate is DataRecord => (
			isRecord(candidate) && String(candidate.id) === id && candidate.kind === 'video'
		)) ?? null;
		if (dependencies.immutableProjectGenerations) binding = { sources, id, source };
		return source;
	}

	function liveBinItemId(project: DataRecord, itemId: string | null, monitoredSourceId: string): string | null {
		const clips: unknown = isRecord(project.projectBin) ? project.projectBin.clips : null;
		if (itemId === null || !Array.isArray(clips)) { binBinding = null; return null; }
		if (binBinding?.clips === clips && binBinding.itemId === itemId && binBinding.sourceId === monitoredSourceId) {
			return binBinding.present ? itemId : null;
		}
		const item = clips.find((candidate: unknown): candidate is DataRecord => isRecord(candidate) && candidate.kind === 'video'
			&& String(candidate.binItemId ?? candidate.id) === itemId);
		const present = item !== undefined && String(item.sourceId) === monitoredSourceId;
		if (dependencies.immutableProjectGenerations) binBinding = { clips, itemId, sourceId: monitoredSourceId, present };
		return present ? itemId : null;
	}

	function clearOpenSource(): void {
		binItemId = null;
		sourceId = null;
		projectId = undefined;
		projectToken = null;
		positionFrame = 0;
		binding = null;
		binBinding = null;
		clockBinding = null;
		marks = SOURCE_MONITOR_NO_MARKS;
	}

	/** The open source as the document currently describes it, or null. */
	function open(): OpenSource | null {
		if (sourceId === null) return null;
		const project = dependencies.getProject();
		const generation = dependencies.projectGeneration;
		const token = projectToken;
		if (projectId !== project.id || (generation && token && !isCurrentAssertion(() => generation.assertCurrent(token)))) {
			clearOpenSource();
			return null;
		}
		const source = findVideoSource(project, sourceId);
		if (!source) return null;
		const count = Number(source.sourceFrameCount);
		if (!isSafeIntegerInRange(count, 1)) return null;
		return { source, sourceFrameCount: count, binItemId: liveBinItemId(project, binItemId, sourceId) };
	}

	function view(): SourceMonitorView {
		dependencies.lifetime.assertActive();
		return currentView();
	}

	function currentView(opened = open()): SourceMonitorView {
		if (!opened) return EMPTY_VIEW;
		const { rate, clock } = sourceClock(opened);
		const position = clampSourceFrame(positionFrame, opened.sourceFrameCount);
		// The view reports only marks the media can still hold, on the same rule
		// the edit reads them by.
		const stated = normalizeSourceMonitorMarks(marks, opened.sourceFrameCount);
		return Object.freeze({
			openRevision,
			binItemId: opened.binItemId,
			sourceId,
			sourceName: typeof opened.source.name === 'string' ? opened.source.name : null,
			frameRate: rate,
			sourceFrameCount: opened.sourceFrameCount,
			positionFrame: position,
			markIn: stated.markIn,
			markOut: stated.markOut,
			timecodeLabel: clock.timecodeLabelAtFrame(position),
			mediaSeconds: clock.mediaSecondsAtFrame(position),
		});
	}

	function published(opened?: OpenSource): SourceMonitorView {
		const next = currentView(opened);
		dependencies.publishProjectState();
		return next;
	}

	function adopt(
		nextBinItemId: string | null,
		nextSourceId: string,
		options: SourceMonitorOpenOptions,
	): SourceMonitorView {
		const project = dependencies.getProject();
		const source = findVideoSource(project, nextSourceId);
		if (!source) throw new ReferenceError(`Unknown video source: ${nextSourceId}.`);
		const count = Number(source.sourceFrameCount);
		if (!isSafeIntegerInRange(count, 1)) {
			throw new RangeError(`Video source ${nextSourceId} has no frames to monitor.`);
		}
		projectToken = dependencies.projectGeneration?.capture(typeof project.id === 'string' ? project.id : null) ?? null;
		projectId = project.id;
		binItemId = nextBinItemId;
		sourceId = nextSourceId;
		positionFrame = clampSourceFrame(options.positionFrame ?? 0, count);
		marks = normalizedOpenMarks(options, count);
		openRevision += 1;
		return published();
	}

	function mutate(change: (opened: OpenSource) => boolean | void): SourceMonitorView {
		dependencies.lifetime.assertActive();
		const opened = open();
		if (!opened) return EMPTY_VIEW;
		return change(opened) === false ? currentView(opened) : published(opened);
	}

	return Object.freeze({
		view,

		open(nextBinItemId: string, options: SourceMonitorOpenOptions = {}): SourceMonitorView {
			dependencies.lifetime.assertActive();
			const item = requireBinVideoClip(dependencies.getProject(), nextBinItemId);
			return adopt(String(item.binItemId ?? item.id), String(item.sourceId), options);
		},

		/**
		 * Open a source directly, remembering the bin item that carries it when
		 * there is one: match-frame arrives with a source, and an edit needs the
		 * item to find the audio that belongs with it.
		 */
		openSource(nextSourceId: string, options: SourceMonitorOpenOptions = {}): SourceMonitorView {
			dependencies.lifetime.assertActive();
			const item = findBinVideoClip(dependencies.getProject(), (clip) => String(clip.sourceId) === nextSourceId);
			return adopt(item ? String(item.binItemId ?? item.id) : null, nextSourceId, options);
		},

		close(): SourceMonitorView {
			dependencies.lifetime.assertActive();
			clearOpenSource();
			return published();
		},

		seek: (frame: number) => mutate((opened) => {
			positionFrame = clampSourceFrame(frame, opened.sourceFrameCount);
		}),
		seekMediaTime: (seconds: number) => mutate((opened) => {
			const frame = sourceClock(opened).clock.frameAtMediaSeconds(seconds);
			if (frame === positionFrame) return false;
			positionFrame = frame;
		}),

		step: (frameDelta: number) => mutate((opened) => {
			positionFrame = stepSourceFrame(positionFrame, frameDelta, opened.sourceFrameCount);
		}),

		markIn: (frame?: number | null) => mutate((opened) => {
			marks = markSourceIn(marks, frame ?? positionFrame, opened.sourceFrameCount);
		}),

		markOut: (frame?: number | null) => mutate((opened) => {
			marks = markSourceOut(marks, frame ?? positionFrame, opened.sourceFrameCount);
		}),

		clearMarks: () => mutate(() => {
			marks = SOURCE_MONITOR_NO_MARKS;
		}),

		points(requestedBinItemId: string | null, sequencePointCount: number): SourceMonitorPoints | null {
			dependencies.lifetime.assertActive();
			const opened = open();
			// Marks belong to the item they were set on. Editing a different item
			// reads no marks at all rather than borrowing somebody else's range.
			if (!opened || opened.binItemId === null || opened.binItemId !== requestedBinItemId) return null;
			return resolveSourceMonitorPoints(marks, opened.sourceFrameCount, sequencePointCount);
		},
	});
}

/** Marks supplied at open time are admitted by the same rule the user's are. */
function normalizedOpenMarks(
	options: SourceMonitorOpenOptions,
	sourceFrameCount: number,
): SourceMonitorMarks {
	if (options.markIn == null && options.markOut == null) return SOURCE_MONITOR_NO_MARKS;
	const withIn = options.markIn == null
		? SOURCE_MONITOR_NO_MARKS
		: markSourceIn(SOURCE_MONITOR_NO_MARKS, options.markIn, sourceFrameCount);
	// An out is exclusive, so it is stated here as the last frame it keeps.
	return options.markOut == null
		? withIn
		: markSourceOut(withIn, clampSourceFrame(options.markOut - 1, sourceFrameCount), sourceFrameCount);
}

function requireBinVideoClip(project: DataRecord, binItemId: string): DataRecord {
	const clip = findBinVideoClip(project, (candidate) => (
		String(candidate.binItemId ?? candidate.id) === binItemId || String(candidate.id) === binItemId
	));
	if (!clip) throw new ReferenceError(`The Project Bin has no video item ${binItemId}.`);
	return clip;
}

function findBinVideoClip(project: DataRecord, matches: (clip: DataRecord) => boolean): DataRecord | null {
	const clips = isRecord(project.projectBin) ? project.projectBin.clips : null;
	if (!Array.isArray(clips)) return null;
	return clips.find((clip: unknown): clip is DataRecord => isRecord(clip) && clip.kind === 'video' && matches(clip)) ?? null;
}

function isRecord(value: unknown): value is DataRecord {
	return isNonArrayObject(value);
}
