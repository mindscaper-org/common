/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	validatedHoldTempoEvents,
	compareRationals,
	roundRational,
	type HoldTempoMap,
	type Rational,
} from './timeline-time.ts';
import { HOLD_TEMPO_MAXIMUM_EVENTS } from './musical-map-contract.ts';
import {
	absoluteBigInt, addFractions, assertSafeRational, createExactRationalReader, gcdBigInt,
	normalizeBigFraction, publicRational, safeBigFraction, tempoSegmentSamples, type BigFraction as ExactRational,
} from './timeline-rational-arithmetic.ts';

const MAXIMUM_SAFE_RATIONAL_COMPONENT = BigInt(Number.MAX_SAFE_INTEGER);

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
		validateEventInverseClosure(safeBigFraction(event.beat), exactBeatsPerSample(safeBigFraction(event.bpm), samplesPerMinute), index);
	}
	return true;
}

function validateEventInverseClosure(beat: ExactRational, beatsPerSample: ExactRational, index: number): void {
	const commonDenominator = beat.denominator
		/ gcdBigInt(beat.denominator, beatsPerSample.denominator)
		* beatsPerSample.denominator;
	if (commonDenominator > MAXIMUM_SAFE_RATIONAL_COMPONENT) {
		throw new RangeError(
			`tempoMap.events[${String(index)}] cannot reconcile exact sample edits to a safe rational denominator.`,
		);
	}
	const numerator = beat.numerator * (commonDenominator / beat.denominator)
		+ beatsPerSample.numerator * (commonDenominator / beatsPerSample.denominator);
	const magnitude = absoluteBigInt(numerator);
	if (magnitude > MAXIMUM_SAFE_RATIONAL_COMPONENT
		&& magnitude / gcdBigInt(magnitude, commonDenominator) > MAXIMUM_SAFE_RATIONAL_COMPONENT) {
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
	visitSampleLockedTempoBeats(events, sampleRate, (event, beat, index, increment) => {
		validateEventInverseClosure(beat, increment, index);
		events[index] = { ...event, beat: publicRational(beat) };
	}, firstChanged);
}

/** Derive every beat from authoritative integer sample positions and preceding held tempos. */
export function deriveSampleLockedTempoEventBeats(
	events: readonly SampleLockedTempoEvent[],
	sampleRate: number,
): readonly Rational[] {
	const beats: Rational[] = [];
	visitSampleLockedTempoBeats(events, sampleRate, (_, beat) => { beats.push(publicRational(beat)); });
	return Object.freeze(beats);
}

/** Require exact sample authority and optionally validate the same rows for inverse closure. */
export function validateSampleLockedTempoBeatAuthority(tempoMap: HoldTempoMap, sampleRate: number, withInverseClosure = false): true {
	visitSampleLockedTempoBeats(tempoMap.events, sampleRate, (event, beat, index, increment) => {
		const authored = safeBigFraction(event.beat);
		if (authored.numerator !== beat.numerator || authored.denominator !== beat.denominator) {
			throw new RangeError(`tempoMap.events[${String(index)}].beat must equal its exact sample authority.`);
		}
		if (withInverseClosure) validateEventInverseClosure(beat, increment, index);
	});
	return true;
}

/** Check the persisted extent or sample authority together with exact inverse closure. */
export function validateTempoMapGeometry(tempoMap: HoldTempoMap, sampleRate: number): void {
	validateInverseTempoMap(tempoMap, sampleRate);
	if (tempoMap.mode === 'sampleLocked') {
		validateSampleLockedTempoBeatAuthority(tempoMap, sampleRate, true);
		return;
	}
	const samplesPerMinute = 60n * BigInt(sampleRate);
	let index = 0;
	const end = visitTempoEventPositions(tempoMap, samplesPerMinute, (_, beat, bpm) => {
		validateEventInverseClosure(beat, exactBeatsPerSample(bpm, samplesPerMinute), index++);
	});
	roundRational(end.numerator, end.denominator, 'point');
}

function visitSampleLockedTempoBeats<Event extends SampleLockedTempoEvent>(
	events: readonly Event[],
	sampleRate: number,
	visit: (event: Event, beat: ExactRational, index: number, increment: ExactRational) => void,
	first = 0,
): void {
	if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError('sampleRate must be positive.');
	if (!Array.isArray(events) || !events.length) throw new TypeError('Sample-locked tempo events are required.');
	assertTempoEventBound(events.length);
	const samplesPerMinute = 60n * BigInt(sampleRate);
	const preceding = first > 0 ? events[first - 1] : undefined;
	let beat = preceding?.beat == null ? normalizeBigFraction(0n, 1n) : safeBigFraction(preceding.beat);
	let previousSample = preceding?.samplePosition ?? -1;
	const readTempo = createExactRationalReader();
	let previousBpm = preceding && safeBigFraction(preceding.bpm);
	let previousIncrement = previousBpm && exactBeatsPerSample(previousBpm, samplesPerMinute);
	for (let index = first; index < events.length; index++) {
		const event = events[index]!;
		const sample = event.samplePosition;
		if (typeof sample !== 'number' || !Number.isSafeInteger(sample) || sample <= previousSample || (index === 0 && sample !== 0)) {
			throw new RangeError('Sample-locked tempo positions must increase from sample zero.');
		}
		const bpm = readTempo(event.bpm);
		assertSafeRational(bpm);
		if (bpm.numerator <= 0n) throw new RangeError('Sample-locked tempo values must be positive.');
		const increment = previousIncrement && previousBpm?.numerator === bpm.numerator && previousBpm.denominator === bpm.denominator
			? previousIncrement : exactBeatsPerSample(bpm, samplesPerMinute);
		if (previousIncrement) {
			assertSafeRational(previousIncrement);
			beat = addFractions(beat, previousIncrement, BigInt(sample - previousSample));
			assertSafeRational(beat);
		}
		visit(event, beat, index, increment);
		previousSample = sample;
		previousBpm = bpm;
		previousIncrement = increment;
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
	assertTempoEventBound(tempoMap.events.length);
}

function assertTempoEventBound(count: number): void {
	if (count > HOLD_TEMPO_MAXIMUM_EVENTS) throw new RangeError('A tempo map requires a bounded non-empty event list.');
}

function invertTempoFrames(frames: readonly number[], map: HoldTempoMap, sampleRate: number): Rational[] {
	const queries = frames.map((targetFrame): {
		targetFrame: number; eventFrame: number; beat?: ExactRational; bpm?: ExactRational;
	} => {
		validateInverseFrame(targetFrame);
		return { targetFrame, eventFrame: 0 };
	});
	validateInverseTempoMap(map, sampleRate);
	const samplesPerMinute = 60n * BigInt(sampleRate);
	visitTempoEventFrames(map, samplesPerMinute, (frame, beat, bpm) => {
		for (const query of queries) if (frame <= query.targetFrame) {
			query.eventFrame = frame;
			query.beat = beat;
			query.bpm = bpm;
		}
	});
	let previousBpm: ExactRational | undefined;
	let increment: ExactRational | undefined;
	return queries.map(({ targetFrame, eventFrame, beat, bpm }) => {
		if (!beat || !bpm) throw new RangeError('The tempo event list is incomplete.');
		assertSafeRational(beat);
		if (!increment || bpm !== previousBpm) {
			increment = exactBeatsPerSample(bpm, samplesPerMinute);
			assertSafeRational(increment);
			previousBpm = bpm;
		}
		return publicRational(addFractions(beat, increment, BigInt(targetFrame - eventFrame)));
	});
}

/** Prepare private exact tempo facts for repeated automation queries in one render/schedule. */
export function createSampleFrameBeatProjector(
	tempoMap: HoldTempoMap,
	sampleRate: number,
): (frame: number) => Rational {
	validateInverseTempoMap(tempoMap, sampleRate);
	const samplesPerMinute = 60n * BigInt(sampleRate);
	const facts: { frame: number; beat: ExactRational; increment: ExactRational }[] = [];
	visitTempoEventFrames(tempoMap, samplesPerMinute, (frame, beat, bpm) => {
		assertSafeRational(beat);
		const increment = exactBeatsPerSample(bpm, samplesPerMinute);
		assertSafeRational(increment);
		facts.push({ frame, beat, increment });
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
		return publicRational(addFractions(active.beat, active.increment, BigInt(frame - active.frame)));
	};
}

/** Project the rounded event boundaries in one admitted pass. */
export function tempoEventSampleFrames(tempoMap: HoldTempoMap, sampleRate: number): readonly number[] {
	validateInverseTempoMap(tempoMap, sampleRate);
	const frames: number[] = [];
	visitTempoEventFrames(tempoMap, 60n * BigInt(sampleRate), (frame) => { frames.push(frame); });
	return frames;
}

function visitTempoEventFrames(
	map: HoldTempoMap,
	samplesPerMinute: bigint,
	visit: (frame: number, beat: ExactRational, bpm: ExactRational) => void,
): void {
	visitTempoEventPositions(map, samplesPerMinute, (position, beat, bpm) => {
		const frame = typeof position === 'number' ? position : roundRational(position.numerator, position.denominator, 'point');
		visit(frame, beat, bpm);
	});
}

function visitTempoEventPositions(
	map: HoldTempoMap,
	samplesPerMinute: bigint,
	visit: (position: number | ExactRational, beat: ExactRational, bpm: ExactRational) => void,
): ExactRational {
	let position = normalizeBigFraction(0n, 1n);
	let previousBeat = position;
	let previousBpm: typeof position | undefined;
	validatedHoldTempoEvents(map, (beat, bpm, samplePosition) => {
		if (samplePosition !== undefined) {
			visit(samplePosition, beat, bpm);
			return;
		}
		if (previousBpm) {
			position = addFractions(position, tempoSegmentSamples(beat, previousBeat, previousBpm, samplesPerMinute));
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

function exactBeatsPerSample(bpm: ExactRational, samplesPerMinute: bigint): ExactRational {
	return normalizeBigFraction(bpm.numerator, bpm.denominator * samplesPerMinute);
}
