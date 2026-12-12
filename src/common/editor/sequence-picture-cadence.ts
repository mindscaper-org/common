/* SPDX-License-Identifier: AGPL-3.0-only */

import { sequenceFrameAtSample, sequenceFrameBoundarySample } from './sequence-frame-navigation.ts';
import type { RationalRate } from './timeline-time.ts';

export const SEQUENCE_PICTURE_CADENCE_V1 = 'sequence-grid-v1' as const;
export type SequencePictureCadenceVersion = typeof SEQUENCE_PICTURE_CADENCE_V1;

interface PictureClock {
	readonly sampleStart: number;
	readonly sampleDuration: number;
	readonly sampleRate: number;
	readonly sequenceRate: RationalRate;
	readonly outputRate: RationalRate;
}

export interface SequencePictureCadence {
	readonly firstFrame: number;
	readonly frameCount: number;
	readonly sampleAt: (ordinal: number) => number;
	readonly boundaryAt: (sample: number) => number;
}

export function pictureFrameCount(clock: PictureClock, marker: unknown): bigint {
	const sequenceGrid = requireSequencePictureCadence(clock, marker);
	if (sequenceGrid !== null) return BigInt(sequenceGrid.frameCount);
	const numerator = BigInt(clock.sampleDuration) * BigInt(clock.outputRate.num);
	const denominator = BigInt(clock.sampleRate) * BigInt(clock.outputRate.den);
	return (numerator + denominator - 1n) / denominator;
}

/** Select sequence cadence only for new matching-rate deliveries on a fractional, aligned sample grid. */
export function selectSequencePictureCadence(clock: PictureClock): SequencePictureCadenceVersion | undefined {
	return sequencePictureCadence(clock) === null ? undefined : SEQUENCE_PICTURE_CADENCE_V1;
}

export function readSequencePictureCadence(value: unknown): SequencePictureCadenceVersion | undefined {
	if (value !== undefined && value !== SEQUENCE_PICTURE_CADENCE_V1) throw new RangeError('Unsupported picture cadence.');
	return value;
}

/** Resolve an explicit cadence marker; its absence keeps the historic wall-clock phase. */
export function requireSequencePictureCadence(clock: PictureClock, marker: unknown): SequencePictureCadence | null {
	if (readSequencePictureCadence(marker) === undefined) return null;
	const cadence = sequencePictureCadence(clock);
	if (cadence === null) throw new RangeError('Sequence picture cadence requires aligned endpoints at the matching fractional frame rate.');
	return cadence;
}

function sequencePictureCadence(clock: PictureClock): SequencePictureCadence | null {
	const { sampleStart, sampleDuration, sampleRate, sequenceRate, outputRate } = clock;
	if (BigInt(sequenceRate.num) * BigInt(outputRate.den) !== BigInt(outputRate.num) * BigInt(sequenceRate.den)
		|| BigInt(sampleRate) * BigInt(sequenceRate.den) % BigInt(sequenceRate.num) === 0n) return null;
	const sampleEnd = sampleStart + sampleDuration;
	const sequenceBoundary = (sequenceFrame: number) => sequenceFrameBoundarySample(sequenceFrame, sequenceRate, sampleRate);
	const containingFrame = (sample: number) => sequenceFrameAtSample(sample, sequenceRate, sampleRate);
	const firstFrame = containingFrame(sampleStart);
	const lastFrame = containingFrame(sampleEnd);
	if (firstFrame >= lastFrame || sequenceBoundary(firstFrame) !== sampleStart || sequenceBoundary(lastFrame) !== sampleEnd) return null;
	const frameCount = lastFrame - firstFrame;
	return Object.freeze({
		firstFrame,
		frameCount,
		sampleAt: (ordinal: number) => sequenceBoundary(firstFrame + ordinal),
		boundaryAt(sample: number) {
			if (sample <= sampleStart) return 0;
			if (sample >= sampleEnd) return frameCount;
			const frame = containingFrame(sample);
			return frame - firstFrame + (sequenceBoundary(frame) < sample ? 1 : 0);
		},
	});
}

/** Keep the numeric keyframe frame count inside its existing safe domain. */
export function resolveKeyframePictureFrameCount(clock: PictureClock, marker: unknown): number {
	const count = pictureFrameCount(clock, marker);
	if (count < 1n || count > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new RangeError('Video keyframe export frame count exceeds the safe integer domain.');
	}
	return Number(count);
}

export function createKeyframePictureClock(startFrame: number, endFrame: number, sampleRate: number, rate: RationalRate, marker: unknown) {
	const clock = { sampleStart: startFrame, sampleDuration: endFrame - startFrame, sampleRate, sequenceRate: rate, outputRate: rate };
	const sequenceGrid = requireSequencePictureCadence(clock, marker);
	const frameCount = sequenceGrid?.frameCount ?? resolveKeyframePictureFrameCount(clock, undefined);
	if (sequenceGrid === null) assertFramePositionDomain(startFrame, frameCount, sampleRate, rate);
	return {
		frameCount,
		sequenceFrameAt: (index: number) => sequenceGrid === null ? undefined : sequenceGrid.firstFrame + index,
		positionAt: (index: number) => sequenceGrid === null
			? exactSum(startFrame, exactFrameOffset(index, sampleRate, rate))
			: Object.freeze({ num: sequenceGrid.sampleAt(index), den: 1 }),
	};
}

export function mapKeyframePictureLocalSequencePosition(
	timeline: Readonly<{ num: number; den: number }>,
	startFrame: number,
	durationFrames: number,
	sequenceFrameCount: number,
) {
	const localNumerator = BigInt(timeline.num) - (BigInt(startFrame) * BigInt(timeline.den));
	const maximum = BigInt(durationFrames) * BigInt(timeline.den);
	if (localNumerator < 0n || localNumerator > maximum) {
		throw new RangeError('The video keyframe export position is outside the visible clip range.');
	}
	const numerator = localNumerator * BigInt(sequenceFrameCount);
	const denominator = BigInt(timeline.den) * BigInt(durationFrames);
	const factor = greatestCommonDivisor(numerator, denominator);
	return safeRational(
		numerator / factor,
		denominator / factor,
		'video keyframe export local sequence position',
	);
}

function exactFrameOffset(
	index: number,
	sampleRate: number,
	frameRate: RationalRate,
): Readonly<{ num: number; den: number }> {
	const numerator = BigInt(index) * BigInt(sampleRate) * BigInt(frameRate.den);
	const divisor = BigInt(frameRate.num);
	const factor = greatestCommonDivisor(numerator, divisor);
	return safeRational(numerator / factor, divisor / factor, 'video keyframe export position');
}

function assertFramePositionDomain(
	startFrame: number,
	frameCount: number,
	sampleRate: number,
	frameRate: RationalRate,
): void {
	const commonDenominator = BigInt(frameRate.num);
	const maximumUnreducedNumerator = (BigInt(startFrame) * commonDenominator)
		+ (BigInt(frameCount - 1) * BigInt(sampleRate) * BigInt(frameRate.den));
	if (maximumUnreducedNumerator > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new RangeError('Video keyframe export timeline positions exceed the safe rational domain.');
	}
}

function exactSum(
	integer: number,
	rational: Readonly<{ num: number; den: number }>,
): Readonly<{ num: number; den: number }> {
	return safeRational(
		(BigInt(integer) * BigInt(rational.den)) + BigInt(rational.num),
		BigInt(rational.den),
		'video keyframe export timeline position',
	);
}

function safeRational(numerator: bigint, denominator: bigint, name: string) {
	if (numerator < 0n || denominator < 1n
		|| numerator > BigInt(Number.MAX_SAFE_INTEGER)
		|| denominator > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new RangeError(`${name} exceeds the safe rational domain.`);
	}
	return Object.freeze({ num: Number(numerator), den: Number(denominator) });
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
	let a = left < 0n ? -left : left;
	let b = right < 0n ? -right : right;
	while (b !== 0n) [a, b] = [b, a % b];
	return a === 0n ? 1n : a;
}
