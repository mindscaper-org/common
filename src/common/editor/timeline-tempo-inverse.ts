/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	addMultiplyDivideRationals,
	validatedHoldTempoEvents,
	compareRationals,
	normalizeRational,
	roundRational,
	type HoldTempoMap,
	type Rational,
} from './timeline-time.ts';

const MAXIMUM_SAFE_RATIONAL_COMPONENT = BigInt(Number.MAX_SAFE_INTEGER);

type ExactRational = Readonly<{ numerator: bigint; denominator: bigint }>;

interface SampleLockedTempoEvent {
	readonly bpm: Rational;
	readonly samplePosition?: number;
}

/** Prove that each tempo segment can add exact sample quanta inside the JSON-safe rational domain. */
export function validateTempoInverseRationalClosure(tempoMap: HoldTempoMap, sampleRate: number): true {
	if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError('sampleRate must be positive.');
	if (!Array.isArray(tempoMap?.events) || !tempoMap.events.length) throw new TypeError('A hold tempo map is required.');
	for (const [index, event] of tempoMap.events.entries()) {
		const beat = bigRational(event.beat);
		const bpm = bigRational(event.bpm);
		const beatsPerSample = reduceBigRational(
			bpm.numerator,
			bpm.denominator * 60n * BigInt(sampleRate),
		);
		const commonDenominator = beat.denominator
			/ greatestCommonDivisor(beat.denominator, beatsPerSample.denominator)
			* beatsPerSample.denominator;
		if (commonDenominator > MAXIMUM_SAFE_RATIONAL_COMPONENT) {
			throw new RangeError(
				`tempoMap.events[${String(index)}] cannot reconcile exact sample edits to a safe rational denominator.`,
			);
		}
		const sum = reduceBigRational(
			beat.numerator * (commonDenominator / beat.denominator)
				+ beatsPerSample.numerator * (commonDenominator / beatsPerSample.denominator),
			commonDenominator,
		);
		if (absoluteBigInt(sum.numerator) > MAXIMUM_SAFE_RATIONAL_COMPONENT
			|| sum.denominator > MAXIMUM_SAFE_RATIONAL_COMPONENT) {
			throw new RangeError(
				`tempoMap.events[${String(index)}] cannot reconcile exact sample edits to a safe rational value.`,
			);
		}
	}
	return true;
}

/** Derive every beat from authoritative integer sample positions and preceding held tempos. */
export function deriveSampleLockedTempoEventBeats(
	events: readonly SampleLockedTempoEvent[],
	sampleRate: number,
): readonly Rational[] {
	const beats: Rational[] = [];
	visitSampleLockedTempoBeats(events, sampleRate, (_, beat) => { beats.push(beat); });
	return Object.freeze(beats);
}

/** Require persisted derived beats to agree exactly with sample-locked authority. */
export function validateSampleLockedTempoBeatAuthority(tempoMap: HoldTempoMap, sampleRate: number): true {
	visitSampleLockedTempoBeats(tempoMap.events, sampleRate, (event, beat, index) => {
		if (compareRationals(event.beat, beat) !== 0) {
			throw new RangeError(`tempoMap.events[${String(index)}].beat must equal its exact sample authority.`);
		}
	});
	return true;
}

function visitSampleLockedTempoBeats<Event extends SampleLockedTempoEvent>(
	events: readonly Event[],
	sampleRate: number,
	visit: (event: Event, beat: Rational, index: number) => void,
): void {
	if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError('sampleRate must be positive.');
	if (!Array.isArray(events) || !events.length) throw new TypeError('Sample-locked tempo events are required.');
	let beat = normalizeRational(0);
	let previousSample = -1;
	let previousBpm: Rational | undefined;
	for (const [index, event] of events.entries()) {
		const sample = Number(event.samplePosition);
		if (!Number.isSafeInteger(sample) || sample < 0 || (index === 0 && sample !== 0) || sample <= previousSample) {
			throw new RangeError('Sample-locked tempo positions must increase from sample zero.');
		}
		const bpm = normalizeRational(event.bpm, { maximumDenominator: Number.MAX_SAFE_INTEGER });
		if (bpm.num <= 0) throw new RangeError('Sample-locked tempo values must be positive.');
		if (previousBpm) {
			beat = addMultiplyDivideRationals(beat, sample - previousSample, beatsAtOneSample(bigRational(previousBpm), sampleRate), 1);
		}
		visit(event, beat, index);
		previousSample = sample;
		previousBpm = bpm;
	}
}

/** Invert a hold-only tempo map at one integer sample position without accumulating rounded segments. */
export function sampleFrameToBeat(
	frame: number,
	tempoMap: HoldTempoMap,
	sampleRate: number,
): Rational {
	return invertTempoFrames([frame], tempoMap, sampleRate)[0]!;
}

/** Invert both viewport edges using a single exact tempo-frame preparation. */
export function sampleFrameRangeToBeats(
	startFrame: number,
	endFrame: number,
	tempoMap: HoldTempoMap,
	sampleRate: number,
): readonly [Rational, Rational] {
	const [start, end] = invertTempoFrames([startFrame, endFrame], tempoMap, sampleRate);
	return [start!, end!];
}

function validateInverseFrame(frame: number): void {
	if (!Number.isSafeInteger(frame) || frame < 0) throw new RangeError('frame must be a non-negative safe integer.');
}

function validateInverseTempoMap(tempoMap: HoldTempoMap, sampleRate: number): void {
	if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError('sampleRate must be positive.');
	if (!Array.isArray(tempoMap?.events) || !tempoMap.events.length) throw new TypeError('A hold tempo map is required.');
}

function invertTempoFrames(frames: readonly number[], map: HoldTempoMap, sampleRate: number): Rational[] {
	const queries = frames.map((targetFrame): {
		targetFrame: number; eventFrame: number; beat?: ExactRational; bpm?: ExactRational;
	} => {
		validateInverseFrame(targetFrame);
		return { targetFrame, eventFrame: 0 };
	});
	validateInverseTempoMap(map, sampleRate);
	visitTempoEventFrames(map, sampleRate, (frame, beat, bpm) => {
		for (const query of queries) if (frame <= query.targetFrame) {
			query.eventFrame = frame;
			query.beat = beat;
			query.bpm = bpm;
		}
	});
	return queries.map(({ targetFrame, eventFrame, beat, bpm }) => {
		if (!beat || !bpm) throw new RangeError('The tempo event list is incomplete.');
		return addMultiplyDivideRationals(publicRational(beat), targetFrame - eventFrame, beatsAtOneSample(bpm, sampleRate), 1);
	});
}

/** Prepare private exact tempo facts for repeated automation queries in one render/schedule. */
export function createSampleFrameBeatProjector(
	tempoMap: HoldTempoMap,
	sampleRate: number,
): (frame: number) => Rational {
	validateInverseTempoMap(tempoMap, sampleRate);
	const facts: { frame: number; beat: Rational; beatsPerSample: Rational }[] = [];
	visitTempoEventFrames(tempoMap, sampleRate, (frame, beat, bpm) => {
		facts.push({ frame, beat: publicRational(beat), beatsPerSample: beatsAtOneSample(bpm, sampleRate) });
	});
	return (frame): Rational => {
		validateInverseFrame(frame);
		let lower = 1;
		let upper = facts.length;
		while (lower < upper) {
			const middle = lower + Math.floor((upper - lower) / 2);
			if (facts[middle]!.frame <= frame) lower = middle + 1;
			else upper = middle;
		}
		const active = facts[lower - 1]!;
		return addMultiplyDivideRationals(active.beat, frame - active.frame, active.beatsPerSample, 1);
	};
}

/** Project the rounded event boundaries in one admitted pass. */
export function tempoEventSampleFrames(tempoMap: HoldTempoMap, sampleRate: number): readonly number[] {
	validateInverseTempoMap(tempoMap, sampleRate);
	const frames: number[] = [];
	visitTempoEventFrames(tempoMap, sampleRate, (frame) => { frames.push(frame); });
	return frames;
}

function visitTempoEventFrames(
	map: HoldTempoMap,
	sampleRate: number,
	visit: (frame: number, beat: ExactRational, bpm: ExactRational) => void,
): void {
	const samplesPerMinute = 60n * BigInt(sampleRate);
	let position = reduceBigRational(0n, 1n);
	let previousBeat = position;
	let previousBpm: typeof position | undefined;
	validatedHoldTempoEvents(map, (beat, bpm, samplePosition) => {
		if (samplePosition !== undefined) {
			visit(samplePosition, beat, bpm);
			return;
		}
		if (previousBpm) {
			const span = subtractBigRational(beat, previousBeat);
			position = addBigRational(position, reduceBigRational(
				span.numerator * samplesPerMinute * previousBpm.denominator,
				span.denominator * previousBpm.numerator,
			));
		}
		visit(roundRational(position.numerator, position.denominator, 'point'), beat, bpm);
		previousBeat = beat;
		previousBpm = bpm;
	});
}

export function orderedBeatRange(start: Rational, end: Rational): true {
	if (compareRationals(start, end) > 0) throw new RangeError('A musical range cannot have a negative extent.');
	return true;
}

function beatsAtOneSample(bpm: ExactRational, sampleRate: number): Rational {
	return publicRational(reduceBigRational(bpm.numerator, bpm.denominator * 60n * BigInt(sampleRate)));
}

function publicRational(value: ExactRational): Rational {
	const num = Number(value.numerator), den = Number(value.denominator);
	if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den)) {
		throw new RangeError('The rational result is outside the safe integer domain.');
	}
	return Object.freeze({ num, den });
}

function bigRational(value: Rational): ExactRational {
	const normalized = normalizeRational(value, { maximumDenominator: Number.MAX_SAFE_INTEGER });
	return Object.freeze({ numerator: BigInt(normalized.num), denominator: BigInt(normalized.den) });
}

function reduceBigRational(
	numerator: bigint,
	denominator: bigint,
): ExactRational {
	if (denominator <= 0n) throw new RangeError('A positive rational denominator is required.');
	const divisor = greatestCommonDivisor(absoluteBigInt(numerator), denominator);
	return Object.freeze({ numerator: numerator / divisor, denominator: denominator / divisor });
}

function addBigRational(
	left: ExactRational,
	right: ExactRational,
): ExactRational {
	return reduceBigRational(
		left.numerator * right.denominator + right.numerator * left.denominator,
		left.denominator * right.denominator,
	);
}

function subtractBigRational(
	left: ExactRational,
	right: ExactRational,
): ExactRational {
	return reduceBigRational(
		left.numerator * right.denominator - right.numerator * left.denominator,
		left.denominator * right.denominator,
	);
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
	let a = absoluteBigInt(left);
	let b = absoluteBigInt(right);
	while (b !== 0n) [a, b] = [b, a % b];
	return a || 1n;
}

function absoluteBigInt(value: bigint): bigint {
	return value < 0n ? -value : value;
}
