/* SPDX-License-Identifier: AGPL-3.0-only */

import { sequenceTimecodeToFrameCount } from './sequence-timecode.ts';
import type { ExactSourceTime } from './video-source-timing-view.ts';

export interface InterchangeCameraTimecode {
	readonly frame: number;
	readonly dropFrame: boolean;
	readonly time: ExactSourceTime;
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
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? value as Readonly<Record<string, unknown>> : null;
}
