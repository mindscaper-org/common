/* SPDX-License-Identifier: AGPL-3.0-only */

import { ARDOUR_SUPERCLOCK_RATE, ARDOUR_TICKS_PER_QUARTER, type ArdourTempoClock, type ArdourTempoPoint } from './ardour-tempo-clock.ts';
import { rationalFromDouble } from './dawproject-format.ts';
import { divideRationals, multiplyDivideRationals, normalizeRational, type HoldTempoEvent, type HoldTempoMap, type SampleFrame } from './timeline-time.ts';
import { validateSampleLockedTempoBeatAuthority, validateTempoInverseRationalClosure } from './timeline-tempo-inverse.ts';

const MAXIMUM_TEMPO_EVENTS = 4096;
const GRID_ERROR_SECONDS = 0.001;

function curvatureError(point: ArdourTempoPoint, start: number, end: number): number {
	const slope = (tick: number) => point.period / (1 + point.period * point.omega * (tick - point.tick) / ARDOUR_TICKS_PER_QUARTER);
	const span = (end - start) / ARDOUR_TICKS_PER_QUARTER;
	const maximumPeriod = Math.max(slope(start), slope(end));
	// A held tempo connects the interval endpoints with a straight time-versus-beat line.
	return Math.abs(point.omega) * maximumPeriod ** 2 * span ** 2 / (8 * ARDOUR_SUPERCLOCK_RATE);
}

export function projectArdourTempo(tempo: ArdourTempoClock, sampleRate: number): { map: HoldTempoMap; conversion?: 'subdivided' | 'anchors' } {
	const { points } = tempo;
	if (points.length > MAXIMUM_TEMPO_EVENTS) throw new RangeError('The Ardour tempo map exceeds the editable grid limit.');
	if (points[0]!.bpm < 1) throw new RangeError('The opening Ardour tempo is below the editable grid minimum.');
	if (!points.some(point => point.omega)) {
		const map: HoldTempoMap = { mode: 'musical', events: points.map((point, index) => ({
			id: `imported-tempo-${index}`, beat: divideRationals(point.tick, ARDOUR_TICKS_PER_QUARTER), bpm: rationalFromDouble(point.bpm),
		})) };
		validateTempoInverseRationalClosure(map, sampleRate);
		return { map };
	}

	const build = (subdivide: boolean): HoldTempoMap => {
		const events: (HoldTempoEvent & { id: string })[] = [];
		const addInterval = (point: ArdourTempoPoint, start: number, end: number): void => {
			const startFrame = tempo.frameAt(start, sampleRate);
			const endFrame = tempo.frameAt(end, sampleRate);
			const middle = start + Math.floor((end - start) / 2);
			if (subdivide && middle > start && curvatureError(point, start, end) > GRID_ERROR_SECONDS) {
				const middleFrame = tempo.frameAt(middle, sampleRate);
				if (middleFrame > startFrame && middleFrame < endFrame) {
					addInterval(point, start, middle);
					addInterval(point, middle, end);
					return;
				}
			}
			if (events.length === MAXIMUM_TEMPO_EVENTS - 1 || endFrame <= startFrame) {
				throw new RangeError('The Ardour tempo anchors exceed the editable grid resolution.');
			}
			const beat = divideRationals(start, ARDOUR_TICKS_PER_QUARTER);
			const beatSpan = divideRationals(end - start, ARDOUR_TICKS_PER_QUARTER);
			const bpm = normalizeRational(multiplyDivideRationals(beatSpan, 60 * sampleRate, endFrame - startFrame));
			events.push({ id: `imported-tempo-${events.length}`, beat, bpm, samplePosition: startFrame as SampleFrame });
		};
		for (let index = 0; index + 1 < points.length; index += 1) {
			addInterval(points[index]!, points[index]!.tick, points[index + 1]!.tick);
		}
		const last = points.at(-1)!;
		events.push({ id: `imported-tempo-${events.length}`, beat: divideRationals(last.tick, ARDOUR_TICKS_PER_QUARTER),
			bpm: rationalFromDouble(last.bpm), samplePosition: tempo.frameAt(last.tick, sampleRate) as SampleFrame });
		const map: HoldTempoMap = { mode: 'sampleLocked', events };
		validateSampleLockedTempoBeatAuthority(map, sampleRate);
		validateTempoInverseRationalClosure(map, sampleRate);
		return map;
	};
	try { return { map: build(true), conversion: 'subdivided' }; }
	catch (error) {
		if (!(error instanceof RangeError)) throw error;
		return { map: build(false), conversion: 'anchors' };
	}
}
