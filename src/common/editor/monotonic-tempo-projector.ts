/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	validatedHoldTempoEvents,
	normalizeRational,
	roundRational,
	type HoldTempoMap,
	type RationalInput,
} from './timeline-time.ts';

interface BigFraction {
	readonly numerator: bigint;
	readonly denominator: bigint;
}

/** Project a nondecreasing beat stream with one exact scan of a held tempo map. */
export function createMonotonicBeatFrameProjector(
	map: HoldTempoMap,
	sampleRate: number,
): (beat: RationalInput) => number;
/** With a viewport limit, return null past its final point-rounded frame. */
export function createMonotonicBeatFrameProjector(
	map: HoldTempoMap,
	sampleRate: number,
	lastFrame: number,
): (beat: RationalInput) => number | null;
export function createMonotonicBeatFrameProjector(
	map: HoldTempoMap,
	sampleRate: number,
	lastFrame?: number,
): (beat: RationalInput) => number | null {
	if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError('sampleRate must be positive.');
	if (lastFrame !== undefined && (!Number.isSafeInteger(lastFrame) || lastFrame < 0)) {
		throw new RangeError('lastFrame must be a non-negative safe integer.');
	}
	const firstExcludedHalfFrame = lastFrame === undefined ? null : 2n * BigInt(lastFrame) + 1n;
	const events: { beat: BigFraction; bpm: BigFraction; samplePosition: number | undefined }[] = [];
	validatedHoldTempoEvents(map, (beat, bpm, samplePosition) => { events.push({ beat, bpm, samplePosition }); });
	let committedIndex = 0;
	let committedSamples = integerFraction(events[0]!.samplePosition ?? 0);
	let previousTarget: BigFraction | null = null;
	return (beat) => {
		const target = fraction(beat);
		if (previousTarget && compare(previousTarget, target) > 0) {
			throw new RangeError('Monotonic tempo projection targets cannot move backwards.');
		}
		let eventIndex = committedIndex;
		let eventSamples = committedSamples;
		let event = events[eventIndex]!;
		while (eventIndex + 1 < events.length) {
			const next = events[eventIndex + 1]!;
			if (compare(next.beat, target) > 0) break;
			eventSamples = next.samplePosition === undefined
				? add(eventSamples, tempoSegmentSamples(next.beat, event.beat, event.bpm, sampleRate))
				: integerFraction(next.samplePosition);
			eventIndex += 1;
			event = next;
		}
		const position = add(eventSamples, tempoSegmentSamples(target, event.beat, event.bpm, sampleRate));
		const frame = firstExcludedHalfFrame !== null && 2n * position.numerator >= firstExcludedHalfFrame * position.denominator
			? null : roundRational(position.numerator, position.denominator, 'point');
		committedIndex = eventIndex;
		committedSamples = eventSamples;
		previousTarget = target;
		return frame;
	};
}

function tempoSegmentSamples(
	endBeat: BigFraction,
	startBeat: BigFraction,
	bpm: BigFraction,
	sampleRate: number,
): BigFraction {
	const span = subtract(endBeat, startBeat);
	return reduce(
		span.numerator * 60n * BigInt(sampleRate) * bpm.denominator,
		span.denominator * bpm.numerator,
	);
}

function fraction(value: RationalInput): BigFraction {
	const rational = normalizeRational(value, { maximumDenominator: Number.MAX_SAFE_INTEGER });
	return reduce(BigInt(rational.num), BigInt(rational.den));
}

function integerFraction(value: number): BigFraction {
	return Object.freeze({ numerator: BigInt(value), denominator: 1n });
}

function add(left: BigFraction, right: BigFraction): BigFraction {
	return reduce(
		left.numerator * right.denominator + right.numerator * left.denominator,
		left.denominator * right.denominator,
	);
}

function subtract(left: BigFraction, right: BigFraction): BigFraction {
	return reduce(
		left.numerator * right.denominator - right.numerator * left.denominator,
		left.denominator * right.denominator,
	);
}

function compare(left: BigFraction, right: BigFraction): -1 | 0 | 1 {
	const difference = left.numerator * right.denominator - right.numerator * left.denominator;
	return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function reduce(numerator: bigint, denominator: bigint): BigFraction {
	if (denominator <= 0n) throw new RangeError('A positive rational denominator is required.');
	const divisor = greatestCommonDivisor(numerator, denominator);
	return Object.freeze({ numerator: numerator / divisor, denominator: denominator / divisor });
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
	let a = left < 0n ? -left : left;
	let b = right;
	while (b !== 0n) [a, b] = [b, a % b];
	return a || 1n;
}
