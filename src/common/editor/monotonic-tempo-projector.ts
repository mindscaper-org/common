/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	validatedHoldTempoEvents,
	roundRational,
	type HoldTempoMap,
	type RationalInput,
} from './timeline-time.ts';
import {
	addFractions, compareFractions, integerFraction, safeBigFraction, tempoSegmentSamples, type BigFraction,
} from './timeline-rational-arithmetic.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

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
	if (!isSafeIntegerInRange(sampleRate, 1)) throw new RangeError('sampleRate must be positive.');
	if (lastFrame !== undefined && (!isSafeIntegerInRange(lastFrame, 0))) {
		throw new RangeError('lastFrame must be a non-negative safe integer.');
	}
	const samplesPerMinute = 60n * BigInt(sampleRate);
	const firstExcludedHalfFrame = lastFrame === undefined ? null : 2n * BigInt(lastFrame) + 1n;
	const events: { beat: BigFraction; bpm: BigFraction; samplePosition: number | undefined }[] = [];
	validatedHoldTempoEvents(map, (beat, bpm, samplePosition) => { events.push({ beat, bpm, samplePosition }); });
	let committedIndex = 0;
	let committedSamples = integerFraction(events[0]!.samplePosition ?? 0);
	let previousTarget: BigFraction | null = null;
	return (beat) => {
		const target = safeBigFraction(beat);
		if (previousTarget && compareFractions(previousTarget, target) > 0) {
			throw new RangeError('Monotonic tempo projection targets cannot move backwards.');
		}
		let eventIndex = committedIndex;
		let eventSamples = committedSamples;
		let event = events[eventIndex]!;
		while (eventIndex + 1 < events.length) {
			const next = events[eventIndex + 1]!;
			if (compareFractions(next.beat, target) > 0) break;
			eventSamples = next.samplePosition === undefined
				? addFractions(eventSamples, tempoSegmentSamples(next.beat, event.beat, event.bpm, samplesPerMinute))
				: integerFraction(next.samplePosition);
			eventIndex += 1;
			event = next;
		}
		const position = addFractions(eventSamples, tempoSegmentSamples(target, event.beat, event.bpm, samplesPerMinute));
		const frame = firstExcludedHalfFrame !== null && 2n * position.numerator >= firstExcludedHalfFrame * position.denominator
			? null : roundRational(position.numerator, position.denominator, 'point');
		committedIndex = eventIndex;
		committedSamples = eventSamples;
		previousTarget = target;
		return frame;
	};
}
