/* SPDX-License-Identifier: AGPL-3.0-only */

import { interchangeSourceInTime } from './interchange-source-in-point.ts';
import { interchangeCameraTimecode } from './interchange-source-timecode.ts';
import type { SequenceRationalRate } from './sequence-timecode.ts';
import { roundRational, type Rational } from './timeline-time.ts';
import { shiftSourceTime } from './video-source-timing-view.ts';

/** EDL source addresses are tape timecode, including the camera's media origin. */
export function edlSourceInPoint(
	clip: Readonly<Record<string, unknown>>,
	source: Readonly<Record<string, unknown>> | undefined,
	rate: SequenceRationalRate,
	sampleRate: number,
): { sourceInFrames: number; sourceOffset?: Rational } {
	const trim = interchangeSourceInTime(clip, source, sampleRate);
	const origin = interchangeCameraTimecode(source)?.time ?? null;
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
