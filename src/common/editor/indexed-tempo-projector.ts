/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	validatedHoldTempoEvents,
	roundRational,
	type HoldTempoMap,
	type RationalInput,
	type SampleFrame,
} from './timeline-time.ts';
import {
	absoluteBigInt, addFractions, bigFraction, compareFractions, divideFractions, integerFraction,
	multiplyFractions, subtractFractions, tempoSegmentSamples, type BigFraction,
} from './timeline-rational-arithmetic.ts';

interface IndexedTempoEvent {
	readonly beat: BigFraction;
	readonly bpm: BigFraction;
	readonly samplePosition: BigFraction;
}

/**
 * Validate and preindex one held tempo map, then point-project beats without
 * rescanning its event prefix. Every result retains origin-exact accumulation
 * and rounds only the final absolute sample coordinate.
 */
export function createIndexedBeatFrameProjector(
	tempoMap: HoldTempoMap,
	sampleRate: number,
	options: Readonly<{ requireExact?: boolean }> = {},
): (beat: RationalInput) => SampleFrame {
	const { events, samplesPerMinute } = indexTempoEvents(tempoMap, sampleRate);
	return (beat) => {
		const position = samplePositionAtBeat(events, bigFraction(beat), samplesPerMinute);
		if (options.requireExact && position.denominator !== 1n) {
			throw new RangeError('The requested beat cannot be represented as an exact sample frame.');
		}
		return roundRational(position.numerator, position.denominator, 'point') as SampleFrame;
	};
}

/** A continuous view clock shares exact event positions; native frame edits round at their own boundary. */
export function createIndexedTempoClock(tempoMap: HoldTempoMap, sampleRate: number): Readonly<{
	beatAtTime(seconds: number): number;
	timeAtBeat(beat: number): number;
}> {
	const { events, samplesPerMinute } = indexTempoEvents(tempoMap, sampleRate);
	const minute = integerFraction(samplesPerMinute);
	const second = integerFraction(sampleRate);
	return Object.freeze({
		beatAtTime(seconds: number) {
			if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError('Source seconds must be non-negative and finite.');
			const position = multiplyFractions(bigFraction(seconds), second);
			let lower = 1, upper = events.length;
			while (lower < upper) {
				const middle = lower + Math.floor((upper - lower) / 2);
				if (compareFractions(events[middle]!.samplePosition, position) <= 0) lower = middle + 1;
				else upper = middle;
			}
			const active = events[lower - 1]!;
			const ticks = multiplyFractions(subtractFractions(position, active.samplePosition), active.bpm);
			return fractionNumber(addFractions(active.beat, divideFractions(ticks, minute)));
		},
		timeAtBeat(beat: number) {
			return fractionNumber(divideFractions(samplePositionAtBeat(events, bigFraction(beat), samplesPerMinute), second));
		},
	});
}

/** Convert the ratio itself to IEEE-754, without overflowing its exact numerator or denominator. */
function fractionNumber(value: BigFraction): number {
	if (value.numerator === 0n) return 0;
	const numerator = absoluteBigInt(value.numerator), denominator = value.denominator;
	let exponent = numerator.toString(2).length - denominator.toString(2).length;
	if (exponent >= 0 ? numerator < denominator << BigInt(exponent) : numerator << BigInt(-exponent) < denominator) exponent--;
	if (exponent > 1023) return value.numerator < 0n ? -Infinity : Infinity;
	const shift = Math.max(-1074, exponent - 52);
	const scaledNumerator = shift <= 0 ? numerator << BigInt(-shift) : numerator;
	const scaledDenominator = shift <= 0 ? denominator : denominator << BigInt(shift);
	let significand = scaledNumerator / scaledDenominator;
	const remainder = (scaledNumerator % scaledDenominator) * 2n;
	if (remainder > scaledDenominator || remainder === scaledDenominator && significand % 2n !== 0n) significand++;
	const magnitude = Number(significand) * 2 ** shift;
	return value.numerator < 0n ? -magnitude : magnitude;
}

function samplePositionAtBeat(events: readonly IndexedTempoEvent[], target: BigFraction, samplesPerMinute: bigint): BigFraction {
	const active = indexedTempoEvent(events, activeEventIndex(events, target));
	return addFractions(active.samplePosition, tempoSegmentSamples(target, active.beat, active.bpm, samplesPerMinute));
}

function indexTempoEvents(tempoMap: HoldTempoMap, sampleRate: number): Readonly<{
	events: readonly IndexedTempoEvent[]; samplesPerMinute: bigint;
}> {
	if (!Number.isSafeInteger(sampleRate)) throw new RangeError('sampleRate must be a safe integer.');
	if (sampleRate <= 0) throw new RangeError('sampleRate must be positive.');
	const samplesPerMinute = 60n * BigInt(sampleRate);
	const result: IndexedTempoEvent[] = [];
	let musicalPosition = integerFraction(0);
	validatedHoldTempoEvents(tempoMap, (beat, bpm, samplePosition) => {
		if (samplePosition === undefined && result.length > 0) {
			const previous = indexedTempoEvent(result, result.length - 1);
			musicalPosition = addFractions(
				musicalPosition,
				tempoSegmentSamples(beat, previous.beat, previous.bpm, samplesPerMinute),
			);
		}
		result.push(Object.freeze({
			beat, bpm,
			samplePosition: samplePosition === undefined ? musicalPosition : integerFraction(samplePosition),
		}));
	});
	return { events: Object.freeze(result), samplesPerMinute };
}

function activeEventIndex(events: readonly IndexedTempoEvent[], target: BigFraction): number {
	let lower = 1;
	let upper = events.length;
	while (lower < upper) {
		const middle = lower + Math.floor((upper - lower) / 2);
		if (compareFractions(indexedTempoEvent(events, middle).beat, target) <= 0) lower = middle + 1;
		else upper = middle;
	}
	return lower - 1;
}

function indexedTempoEvent(events: readonly IndexedTempoEvent[], index: number): IndexedTempoEvent {
	const event = events[index];
	if (!event) throw new RangeError('The indexed tempo map is incomplete.');
	return event;
}
