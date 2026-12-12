/* SPDX-License-Identifier: AGPL-3.0-only */

import { interchangeSourceInTime } from './interchange-source-in-point.ts';
import { sequenceTimecodeToFrameCount, type SequenceRationalRate } from './sequence-timecode.ts';
import { roundRational, type Rational } from './timeline-time.ts';
import { shiftSourceTime, type ExactSourceTime } from './video-source-timing-view.ts';

/** EDL source addresses are tape timecode, including the camera's media origin. */
export function edlSourceInPoint(
	clip: Readonly<Record<string, unknown>>,
	source: Readonly<Record<string, unknown>> | undefined,
	rate: SequenceRationalRate,
	sampleRate: number,
): { sourceInFrames: number; sourceOffset?: Rational } {
	const trim = interchangeSourceInTime(clip, source, sampleRate);
	const origin = cameraTimecodeOrigin(source);
	const hasTapeOrigin = origin !== null && origin.numerator !== 0n;
	const tapeTime = hasTapeOrigin ? shiftSourceTime(trim, origin) : trim;
	const rateNumerator = BigInt(rate.num);
	const rateDenominator = BigInt(rate.den);
	const sourceInFrames = roundRational(tapeTime.numerator * rateNumerator, tapeTime.denominator * rateDenominator, 'point');
	const onEdlGrid = (trim.numerator * rateNumerator) % (trim.denominator * rateDenominator) === 0n;
	if (!hasTapeOrigin && onEdlGrid) return { sourceInFrames };
	const sourceOffset = { num: Number(trim.numerator), den: Number(trim.denominator) };
	return Number.isSafeInteger(sourceOffset.num) && Number.isSafeInteger(sourceOffset.den)
		? { sourceInFrames, sourceOffset } : { sourceInFrames };
}

function cameraTimecodeOrigin(source: Readonly<Record<string, unknown>> | undefined): ExactSourceTime | null {
	const characteristics = record(source?.characteristics);
	const origin = record(characteristics?.startTimecode);
	if (!origin) return null;
	const sourceRate = record(source?.frameRate);
	const num = Number(sourceRate?.num);
	const den = Number(sourceRate?.den);
	if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0) {
		throw new TypeError('A camera timecode origin requires an exact source frame rate.');
	}
	const originFrames = sequenceTimecodeToFrameCount({
		negative: origin.negative === true,
		hours: Number(origin.hours), minutes: Number(origin.minutes),
		seconds: Number(origin.seconds), frames: Number(origin.frames),
	}, { num, den }, origin.dropFrame === true);
	return { numerator: BigInt(originFrames) * BigInt(den), denominator: BigInt(num) };
}

function record(value: unknown): Readonly<Record<string, unknown>> | null {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? value as Readonly<Record<string, unknown>> : null;
}
