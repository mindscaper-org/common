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
	readonly beat?: Rational;
	readonly bpm: Rational;
	readonly samplePosition?: number;
}

/** Prove exact inverse closure for a map, or for one changed event of an admitted map. */
export function validateTempoInverseRationalClosure(tempoMap: HoldTempoMap, sampleRate: number, eventIndex?: number): true {
	validateInverseTempoMap(tempoMap, sampleRate);
	const samplesPerMinute = 60n * BigInt(sampleRate);
	if (eventIndex !== undefined
		&& (!Number.isSafeInteger(eventIndex) || eventIndex < 0 || eventIndex >= tempoMap.events.length)) {
		throw new RangeError('The tempo event index is outside the map.');
	}
	const end = eventIndex === undefined ? tempoMap.events.length : eventIndex + 1;
	for (let index = eventIndex ?? 0; index < end; index++) {
		const event = tempoMap.events[index]!;
		validateEventInverseClosure(bigRational(event.beat), bigRational(event.bpm), index, samplesPerMinute);
	}
	return true;
}

function validateEventInverseClosure(beat: ExactRational, bpm: ExactRational, index: number, samplesPerMinute: bigint): void {
	const beatsPerSample = reduceBigRational(bpm.numerator, bpm.denominator * samplesPerMinute);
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

/** Update a private command draft, starting after any unchanged, previously validated prefix. */
export function reconcileSampleLockedTempoEventSuffix<Event extends SampleLockedTempoEvent & { beat: Rational }>(
	events: Event[],
	sampleRate: number,
	firstChanged: number,
): void {
	const samplesPerMinute = 60n * BigInt(sampleRate);
	visitSampleLockedTempoBeats(events, sampleRate, (event, beat, index, bpm) => {
		validateEventInverseClosure(bigRational(beat), bpm, index, samplesPerMinute);
		events[index] = { ...event, beat };
	}, firstChanged);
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
	visitSampleLockedTempoBeats(tempoMap.events, sampleRate, assertSampleLockedBeat);
	return true;
}

/** Check the persisted extent or sample authority together with exact inverse closure. */
export function validateTempoMapGeometry(tempoMap: HoldTempoMap, sampleRate: number): void {
	validateInverseTempoMap(tempoMap, sampleRate);
	const samplesPerMinute = 60n * BigInt(sampleRate);
	if (tempoMap.mode === 'sampleLocked') {
		visitSampleLockedTempoBeats(tempoMap.events, sampleRate, (event, beat, index, bpm) => {
			assertSampleLockedBeat(event, beat, index);
			validateEventInverseClosure(bigRational(beat), bpm, index, samplesPerMinute);
		});
	} else {
		let index = 0;
		const end = visitTempoEventPositions(tempoMap, samplesPerMinute, (_, beat, bpm) => {
			validateEventInverseClosure(beat, bpm, index++, samplesPerMinute);
		});
		roundRational(end.numerator, end.denominator, 'point');
	}
}

function assertSampleLockedBeat(event: HoldTempoMap['events'][number], beat: Rational, index: number): void {
	if (compareRationals(event.beat, beat) !== 0) {
		throw new RangeError(`tempoMap.events[${String(index)}].beat must equal its exact sample authority.`);
	}
}

function visitSampleLockedTempoBeats<Event extends SampleLockedTempoEvent>(
	events: readonly Event[],
	sampleRate: number,
	visit: (event: Event, beat: Rational, index: number, bpm: ExactRational) => void,
	first = 0,
): void {
	if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError('sampleRate must be positive.');
	if (!Array.isArray(events) || !events.length) throw new TypeError('Sample-locked tempo events are required.');
	const preceding = first > 0 ? events[first - 1] : undefined;
	let beat = preceding?.beat ?? normalizeRational(0);
	let previousSample = preceding?.samplePosition ?? -1;
	let previousBpm = preceding && bigRational(preceding.bpm);
	for (let index = first; index < events.length; index++) {
		const event = events[index]!;
		const sample = event.samplePosition;
		if (typeof sample !== 'number' || !Number.isSafeInteger(sample) || sample <= previousSample || (index === 0 && sample !== 0)) {
			throw new RangeError('Sample-locked tempo positions must increase from sample zero.');
		}
		const bpm = bigRational(event.bpm);
		if (bpm.numerator <= 0n) throw new RangeError('Sample-locked tempo values must be positive.');
		if (previousBpm) {
			beat = addMultiplyDivideRationals(beat, sample - previousSample, beatsAtOneSample(previousBpm, sampleRate), 1);
		}
		visit(event, beat, index, bpm);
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
	visitTempoEventPositions(map, 60n * BigInt(sampleRate), (position, beat, bpm) => {
		const frame = typeof position === 'number' ? position : roundRational(position.numerator, position.denominator, 'point');
		visit(frame, beat, bpm);
	});
}

function visitTempoEventPositions(
	map: HoldTempoMap,
	samplesPerMinute: bigint,
	visit: (position: number | ExactRational, beat: ExactRational, bpm: ExactRational) => void,
): ExactRational {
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
		visit(position, beat, bpm);
		previousBeat = beat;
		previousBpm = bpm;
	});
	return position;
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
