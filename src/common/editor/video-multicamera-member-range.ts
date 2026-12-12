/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	shiftSourceTime, sourceTimeToVideoBoundary, videoBoundaryTime,
	type ExactSourceTime, type VideoSourceTimingView,
} from './video-source-timing-view.ts';

export interface MulticameraSampleRange {
	readonly start: ExactSourceTime;
	readonly end: ExactSourceTime;
}

type MulticameraMemberRange = Readonly<{ kind: 'admitted'; range: MulticameraSampleRange }>
	| Readonly<{ kind: 'outside-source' }>
	| Readonly<{ kind: 'off-boundary'; edge: 'start' | 'end' }>;

export function multicameraSampleRange(
	startFrame: number, frameCount: number, sampleRate: number,
	rate: Readonly<{ num: number; den: number }>, name: string,
): MulticameraSampleRange {
	const endFrame = startFrame + frameCount;
	if (!Number.isSafeInteger(endFrame)) throw new RangeError(`${name} exceeds the safe-integer range.`);
	const sampleNumerator = BigInt(sampleRate) * BigInt(rate.den);
	const rateNumerator = BigInt(rate.num);
	return {
		start: fraction(BigInt(startFrame) * sampleNumerator, rateNumerator),
		end: fraction(BigInt(endFrame) * sampleNumerator, rateNumerator),
	};
}

/** Use the same exact source window for menu admission and persisted group validation. */
export function resolveMulticameraMemberRange(
	groupRange: MulticameraSampleRange, syncOffsetSamples: number,
	sourceSamples: number, sampleRate: number, timingView?: VideoSourceTimingView,
): MulticameraMemberRange {
	const offset = { numerator: BigInt(syncOffsetSamples), denominator: 1n };
	const start = shiftSourceTime(groupRange.start, offset);
	const end = shiftSourceTime(groupRange.end, offset);
	if (start.numerator < 0n || end.numerator > BigInt(sourceSamples) * end.denominator) return { kind: 'outside-source' };
	if (timingView) {
		const frameCount = timingView.kind === 'cfr' ? timingView.frameCount : timingView.index.frameCount;
		for (const [edge, sample] of [['start', start], ['end', end]] as const) {
			const time = { numerator: sample.numerator, denominator: sample.denominator * BigInt(sampleRate) };
			const boundary = sourceTimeToVideoBoundary(timingView, time);
			if (boundary < 0 || boundary > frameCount) return { kind: 'off-boundary', edge };
			const actual = videoBoundaryTime(timingView, boundary);
			if (actual.numerator * time.denominator !== time.numerator * actual.denominator) return { kind: 'off-boundary', edge };
		}
	}
	return { kind: 'admitted', range: { start, end } };
}

function fraction(numerator: bigint, denominator: bigint): ExactSourceTime {
	if (denominator === 0n) throw new RangeError('An exact multicamera sample denominator cannot be zero.');
	if (denominator < 0n) { numerator = -numerator; denominator = -denominator; }
	let left = numerator < 0n ? -numerator : numerator;
	let right = denominator;
	while (right !== 0n) [left, right] = [right, left % right];
	const divisor = left === 0n ? 1n : left;
	return { numerator: numerator / divisor, denominator: denominator / divisor };
}
