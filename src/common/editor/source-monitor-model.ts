/* SPDX-License-Identifier: AGPL-3.0-only */

import { projectTrackFolderMediaStateV12 } from './track-folder-media-runtime.ts';
import { sequenceFrameAtSample } from './sequence-frame-navigation.ts';
import { proportionalSourceFrame, resolveProgramVideoClipAtFrame, sourceFrameTimecodeLabel } from './source-properties-model.ts';
import { normalizeVideoSourceCharacteristicsForConsumer } from './video-source-characteristics-consumer.ts';
import { browserVideoFrameSeekSeconds } from './video-drawable-interval.ts';
import { videoFrameToSampleFrame, type RationalRate } from './timeline-time.ts';
import { indexedUnretimedVideoFrameAtSample } from './video-source-time.ts';
import { videoBoundaryTime, videoSourceTimingView, type VideoSourceTimingView } from './video-source-timing-view.ts';
import { resolveVideoSourceTimingViews } from './video-source-timing-views.ts';
import {
	resolveVideoRetimeProgramOrdinal,
	VideoRetimeProgramOrdinalUnavailableError,
	type VideoRetimeProgramOrdinalBridge,
} from './video-retime-program-ordinal-bridge.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';
import { clamp } from '../foundation/number-clamp.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';

/**
 * The source monitor: one video source addressed on its own frame grid.
 *
 * Everything here is stated in source frames. A media element's `currentTime`
 * is a rendering of a position, never the authority behind one — a decoder that
 * lands between frames, or a browser that rounds a seek, must not be able to
 * move a mark the user set.
 *
 * The same module answers what the program playhead is pointing at, because
 * match-frame and replace both need that answer and a second implementation
 * would be a second opinion.
 */

export interface SourceMonitorMarks {
	readonly markIn: number | null;
	readonly markOut: number | null;
}

export interface SourceMonitorPoints {
	readonly sourceIn: number | null;
	readonly sourceOut: number | null;
}

export interface ProgramFrameRequest {
	/** The program playhead, in project samples. */
	readonly sample: number;
	readonly sequenceId?: string | null;
	/** The targeted video lane, preferred when it holds a clip. */
	readonly videoTrackId?: string | null;
}

export interface ProgramFrame {
	readonly clipId: string;
	readonly trackId: string;
	readonly sourceId: string;
	readonly sequenceId: string;
	/** The frame of the source under the playhead. */
	readonly sourceFrame: number;
	/** The clip's own source range. */
	readonly sourceIn: number;
	readonly sourceFrameCount: number;
	readonly sequenceStartFrame: number;
	readonly sequenceFrameCount: number;
	/** The clip's sequence range in project samples, derived from its frames. */
	readonly startFrame: number;
	readonly endFrame: number;
}

export const SOURCE_MONITOR_NO_MARKS: SourceMonitorMarks = Object.freeze({ markIn: null, markOut: null });

type DataRecord = Readonly<Record<string, unknown>>;

/** Keep a position on a frame the source actually has. */
export function clampSourceFrame(frame: number, sourceFrameCount: number): number {
	const bound = positiveSafeInteger(sourceFrameCount, 'sourceFrameCount');
	if (!Number.isFinite(frame)) throw new RangeError('A source position must be a finite number.');
	return clamp(Math.trunc(frame), 0, bound - 1);
}

/** Step the playhead by whole frames, stopping at the ends of the media. */
export function stepSourceFrame(frame: number, delta: number, sourceFrameCount: number): number {
	if (!Number.isSafeInteger(delta)) throw new RangeError('A frame step must be a safe integer.');
	return clampSourceFrame(clampSourceFrame(frame, sourceFrameCount) + delta, sourceFrameCount);
}

/**
 * Set the in mark. An in at or after the current out clears the out rather than
 * swapping the pair: swapping would invent a range the user never marked, and
 * refusing would make their newest mark the one that loses.
 */
export function markSourceIn(
	marks: SourceMonitorMarks,
	frame: number,
	sourceFrameCount: number,
): SourceMonitorMarks {
	const markIn = clampSourceFrame(frame, sourceFrameCount);
	const markOut = normalizeSourceMonitorMarks(marks, sourceFrameCount).markOut;
	return Object.freeze({ markIn, markOut: markOut != null && markOut > markIn ? markOut : null });
}

/**
 * Set the out mark. The out is exclusive, so marking the frame under the
 * playhead keeps that frame: an out of N means N frames.
 */
export function markSourceOut(
	marks: SourceMonitorMarks,
	frame: number,
	sourceFrameCount: number,
): SourceMonitorMarks {
	const markOut = clampSourceFrame(frame, sourceFrameCount) + 1;
	const markIn = normalizeSourceMonitorMarks(marks, sourceFrameCount).markIn;
	return Object.freeze({ markIn: markIn != null && markIn < markOut ? markIn : null, markOut });
}

/**
 * The source points an edit reads from the monitor.
 *
 * A three-point edit needs three points in total. Whatever the marks state is
 * used as given; when the marks and the sequence selection together state fewer
 * than three, the missing source points are filled from the source's own
 * boundaries — the in point first — so an unmarked monitor still edits the
 * whole source, exactly as it did before marking existed.
 */
export function resolveSourceMonitorPoints(
	marks: SourceMonitorMarks,
	sourceFrameCount: number,
	sequencePointCount: number,
): SourceMonitorPoints {
	const bound = positiveSafeInteger(sourceFrameCount, 'sourceFrameCount');
	const stated = safeInteger(sequencePointCount, 'sequencePointCount');
	if (stated < 1 || stated > 2) throw new RangeError('A sequence states one or two points.');
	const { markIn, markOut } = normalizeSourceMonitorMarks(marks, bound);
	let sourceIn = markIn;
	let sourceOut = markOut;
	if (sourceIn == null && (stated === 1 || sourceOut == null)) sourceIn = 0;
	if (sourceOut == null && stated === 1) sourceOut = bound;
	return Object.freeze({ sourceIn, sourceOut });
}

/** Seek near the start of the requested source picture's presentation interval. */
export function sourceFrameToMediaSeconds(frame: number, rate: RationalRate, sourceValue?: unknown): number {
	const normalizedRate = frameRate(rate);
	const timing = monitorTimingView(sourceValue);
	const sourceFrameCount = timing ? Number(record(sourceValue, 'source').sourceFrameCount) : 0;
	return mediaSecondsAtSourceFrame(frame, normalizedRate, sourceFrameCount, timing);
}

function mediaSecondsAtSourceFrame(
	frame: number, { num, den }: RationalRate, sourceFrameCount: number, timing: VideoSourceTimingView | null,
): number {
	if (timing) {
		const position = clampSourceFrame(frame, sourceFrameCount);
		return browserVideoFrameSeekSeconds(boundarySeconds(timing, position), boundarySeconds(timing, position + 1));
	}
	const position = Math.max(0, Math.trunc(frame));
	return browserVideoFrameSeekSeconds(position * den / num, (position + 1) * den / num);
}

/** Read a media element's clock back as the source frame it is inside. */
export function mediaSecondsToSourceFrame(
	seconds: number,
	rate: RationalRate,
	sourceFrameCount: number,
	sourceValue?: unknown,
): number {
	const normalizedRate = frameRate(rate);
	if (!Number.isFinite(seconds)) throw new RangeError('A media position must be a finite number.');
	return sourceFrameAtMediaSeconds(seconds, normalizedRate, sourceFrameCount, monitorTimingView(sourceValue));
}

function sourceFrameAtMediaSeconds(
	seconds: number, { num, den }: RationalRate, sourceFrameCount: number, timing: VideoSourceTimingView | null,
): number {
	if (timing) {
		let lower = 0;
		let upper = positiveSafeInteger(sourceFrameCount, 'sourceFrameCount');
		while (lower + 1 < upper) {
			const middle = lower + Math.floor((upper - lower) / 2);
			if (boundarySeconds(timing, middle) <= seconds) lower = middle;
			else upper = middle;
		}
		return lower;
	}
	return clampSourceFrame(Math.floor(Math.max(0, seconds) * num / den), sourceFrameCount);
}

/** Bind media time conversions and the timecode origin for one source. */
export function bindSourceMonitorClock(rate: RationalRate, sourceFrameCount: number, sourceValue: unknown) {
	const timing = monitorTimingView(sourceValue);
	const origin = sourceValue == null ? null : sourceMonitorTimecodeOrigin(record(sourceValue, 'source'), rate);
	return {
		timecodeLabelAtFrame: (frame: number) => sourceFrameTimecodeLabel(rate, origin, Math.max(0, Math.trunc(frame))),
		mediaSecondsAtFrame: (frame: number) => mediaSecondsAtSourceFrame(frame, rate, sourceFrameCount, timing),
		frameAtMediaSeconds: (seconds: number) => {
			if (!Number.isFinite(seconds)) throw new RangeError('A media position must be a finite number.');
			return sourceFrameAtMediaSeconds(seconds, rate, sourceFrameCount, timing);
		},
	};
}

function monitorTimingView(sourceValue: unknown): VideoSourceTimingView | null {
	if (sourceValue == null) return null;
	const source = record(sourceValue, 'source');
	if (source.timingDecision == null) return null;
	return videoSourceTimingView(resolveVideoSourceTimingViews({ sources: [source] }), source);
}

function boundarySeconds(timing: VideoSourceTimingView, frame: number): number {
	const time = videoBoundaryTime(timing, frame);
	return Number(time.numerator) / Number(time.denominator);
}

/** The SMPTE label this source's own origin gives one of its frames. */
export function sourceMonitorTimecodeLabel(sourceValue: unknown, frame: number): string {
	const source = record(sourceValue, 'source');
	const rate = frameRate(source.frameRate);
	return sourceFrameTimecodeLabel(rate, sourceMonitorTimecodeOrigin(source, rate), Math.max(0, Math.trunc(frame)));
}

function sourceMonitorTimecodeOrigin(source: DataRecord, rate: RationalRate) {
	return normalizeVideoSourceCharacteristicsForConsumer(source.characteristics ?? null, { rate }).startTimecode;
}

/**
 * What the program playhead is pointing at: which clip, which frame of which
 * source, and the clip's own range.
 *
 * A targeted video lane wins when it holds a clip under the playhead, because
 * an edit that lifts and places has to agree about the lane. Without a target,
 * match-frame and the source timecode readout use the foreground video.
 */
export function resolveProgramFrame(
	projectValue: unknown,
	request: ProgramFrameRequest,
	bridgeValue?: VideoRetimeProgramOrdinalBridge,
): ProgramFrame | null {
	const project = projectTrackFolderMediaStateV12(record(projectValue, 'project'));
	const sampleRate = positiveSafeInteger(project.sampleRate, 'project.sampleRate');
	const sequenceId = String(request.sequenceId ?? project.primarySequenceId ?? '');
	const sequence = arrayOf(project.sequences).find((candidate) => String(candidate.id) === sequenceId);
	if (!sequence) return null;
	const rate = frameRate(sequence.rate);
	const timelineSample = Math.max(0, safeInteger(request.sample, 'program sample'));
	const frame = sequenceFrameAtSample(timelineSample, rate, sampleRate);
	const selection = resolveProgramVideoClipAtFrame(project, sequence, frame, request.videoTrackId);
	if (!selection?.trackId) return null;
	const { clip: matched, trackId, start: sequenceStartFrame, end: sequenceEndFrame } = selection;
	const sequenceFrameCount = sequenceEndFrame - sequenceStartFrame;
	const sourceIn = Number(matched.sourceInFrame ?? matched.sourceStartFrame ?? 0);
	const source = arrayOf(project.sources).find((candidate) => (
		candidate.kind === 'video' && String(candidate.id) === String(matched.sourceId)
	));
	const retimed = matched.retimeMap != null;
	if (retimed && (!source || !bridgeValue)) {
		throw new VideoRetimeProgramOrdinalUnavailableError();
	}
	const retimedSourceFrame = source && bridgeValue
		? resolveVideoRetimeProgramOrdinal(bridgeValue, {
			project,
			clip: matched,
			source,
			timelineSample,
		})
		: null;
	const sourceFrameCount = Number(matched.sourceFrameCount ?? matched.sourceDurationFrames ?? sequenceFrameCount);
	return Object.freeze({
		clipId: String(matched.id),
		trackId,
		sourceId: String(matched.sourceId),
		sequenceId,
		sourceFrame: retimedSourceFrame
			?? (source && indexedUnretimedVideoFrameAtSample(project, matched, source, timelineSample))
			?? proportionalSourceFrame(
				sourceIn, sourceFrameCount,
				sequenceStartFrame, sequenceFrameCount, frame,
			),
		sourceIn: Number.isSafeInteger(sourceIn) ? sourceIn : 0,
		sourceFrameCount,
		sequenceStartFrame,
		sequenceFrameCount,
		startFrame: videoFrameToSampleFrame(sequenceStartFrame, rate, sampleRate, 'point'),
		endFrame: videoFrameToSampleFrame(sequenceEndFrame, rate, sampleRate, 'point'),
	});
}

/**
 * Drop a mark the media can no longer hold, and an out that lost its order. A
 * re-read that shortened a source leaves marks past its end; dropping them asks
 * the user to mark again rather than quietly moving the point they set.
 */
export function normalizeSourceMonitorMarks(
	marks: SourceMonitorMarks,
	sourceFrameCount: number,
): SourceMonitorMarks {
	const inside = (value: number | null, bound: number): number | null => (
		value != null && isSafeIntegerInRange(value, 0) && value <= bound ? value : null
	);
	const markIn = inside(marks?.markIn ?? null, sourceFrameCount - 1);
	const markOut = inside(marks?.markOut ?? null, sourceFrameCount);
	if (markIn != null && markOut != null && markOut <= markIn) return SOURCE_MONITOR_NO_MARKS;
	return Object.freeze({ markIn, markOut });
}

function arrayOf(value: unknown): DataRecord[] {
	return Array.isArray(value) ? value.filter(isRecord) : [];
}

function record(value: unknown, name: string): DataRecord {
	if (!isRecord(value)) throw new TypeError(`${name} must be an object.`);
	return value;
}

function isRecord(value: unknown): value is DataRecord {
	return isNonArrayObject(value);
}

function frameRate(value: unknown): RationalRate {
	if (!isRecord(value)) throw new TypeError('A frame rate must be rational.');
	return Object.freeze({
		num: positiveSafeInteger(value.num, 'rate.num'),
		den: positiveSafeInteger(value.den, 'rate.den'),
	});
}

function safeInteger(value: unknown, name: string): number {
	if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer.`);
	return Number(value);
}

function positiveSafeInteger(value: unknown, name: string): number {
	if (!isSafeIntegerInRange(value, 1)) throw new RangeError(`${name} must be a positive safe integer.`);
	return Number(value);
}
