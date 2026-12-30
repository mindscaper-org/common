/* SPDX-License-Identifier: AGPL-3.0-only */

import { isSequenceDropFrameRate, sequenceTimecodeFromFrameCount, sequenceTimecodeToFrameCount } from './sequence-timecode.ts';
import { multiplyRationals, type Rational } from './timeline-time.ts';
import type { VideoSourceStartTimecode } from './video-source-characteristics.ts';
import type { ExactSourceTime } from './video-source-timing-view.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';

export interface InterchangeCameraTimecode {
	readonly frame: number;
	readonly dropFrame: boolean;
	readonly time: ExactSourceTime;
}

/** Restore an authored clock only when its origin is a whole source frame. */
export function interchangeSourceStartTimecode(sourceStart: Rational, rate: Rational, dropFrame: boolean): VideoSourceStartTimecode | null {
	if (dropFrame && !isSequenceDropFrameRate(rate)) return null;
	const frames = multiplyRationals(sourceStart, rate);
	return frames.den === 1 ? { ...sequenceTimecodeFromFrameCount(frames.num, rate, dropFrame), dropFrame } : null;
}

/** Use the probe's source-frame clock for tape and media timestamps. */
export function interchangeCameraTimecode(source: Readonly<Record<string, unknown>> | undefined): InterchangeCameraTimecode | null {
	const characteristics = record(source?.characteristics);
	const origin = record(characteristics?.startTimecode);
	if (!origin) return null;
	const sourceRate = record(source?.frameRate);
	const num = Number(sourceRate?.num);
	const den = Number(sourceRate?.den);
	if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0) {
		throw new TypeError('A camera timecode origin requires an exact source frame rate.');
	}
	const dropFrame = origin.dropFrame === true;
	const frame = sequenceTimecodeToFrameCount({
		negative: origin.negative === true,
		hours: Number(origin.hours), minutes: Number(origin.minutes),
		seconds: Number(origin.seconds), frames: Number(origin.frames),
	}, { num, den }, dropFrame);
	return { frame, dropFrame, time: { numerator: BigInt(frame) * BigInt(den), denominator: BigInt(num) } };
}

function record(value: unknown): Readonly<Record<string, unknown>> | null {
	return isNonArrayObject(value)
		? value as Readonly<Record<string, unknown>> : null;
}
