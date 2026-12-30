/* SPDX-License-Identifier: AGPL-3.0-only */

import { childElement, childElements, type XmlElement } from './dawproject-xml.ts';
import { divideRationals, multiplyRationals, roundRational, subtractRationals, type Rational } from './timeline-time.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

export const ARDOUR_SUPERCLOCK_RATE = 282240000;
export const ARDOUR_TICKS_PER_QUARTER = 1920;

export interface ArdourTempoPoint {
	readonly tick: number;
	readonly superclock: number;
	readonly period: number;
	readonly omega: number;
	readonly bpm: number;
}

function rounded(value: number): number {
	const result = value < 0 ? -Math.round(-value) : Math.round(value);
	if (!Number.isSafeInteger(result)) throw new RangeError('Ardour tempo projection is out of range.');
	return result;
}

function superclockOnSegment(point: ArdourTempoPoint, tick: number): number {
	const quarters = (tick - point.tick) / ARDOUR_TICKS_PER_QUARTER;
	const linear = point.period * quarters;
	// Ardour integrates the reciprocal of the linear tempo in quarter-note space.
	const elapsed = point.omega ? Math.log1p(linear * point.omega) / point.omega : linear;
	return rounded(point.superclock + rounded(elapsed));
}

export function createArdourTempoClock(points: readonly ArdourTempoPoint[]) {
	const segment = (axis: 'tick' | 'superclock', target: number): ArdourTempoPoint => {
		let low = 0, high = points.length;
		while (low + 1 < high) {
			const middle = Math.floor((low + high) / 2);
			if (points[middle]![axis] <= target) low = middle;
			else high = middle;
		}
		return points[low]!;
	};
	const superclockAt = (tick: number): number => superclockOnSegment(segment('tick', tick), tick);
	const atTick = (tick: number): Rational => divideRationals(superclockAt(tick), ARDOUR_SUPERCLOCK_RATE);
	const tickAt = (time: Rational): number => {
		const superclock = multiplyRationals(time, ARDOUR_SUPERCLOCK_RATE);
		const value = superclock.num / superclock.den;
		const point = segment('superclock', value);
		const elapsed = value - point.superclock;
		const quarters = point.omega ? Math.expm1(point.omega * elapsed) / (point.period * point.omega) : elapsed / point.period;
		return rounded(point.tick + quarters * ARDOUR_TICKS_PER_QUARTER);
	};
	const frameAt = (tick: number, sampleRate: number, originTick = 0): number => roundRational(
		(BigInt(superclockAt(tick)) - BigInt(superclockAt(originTick))) * BigInt(sampleRate), ARDOUR_SUPERCLOCK_RATE, 'point');
	return { points, superclockAt, atTick, tickAt, frameAt };
}

export type ArdourTempoClock = ReturnType<typeof createArdourTempoClock>;

export class ArdourBeatClockUnavailableError extends RangeError {}

function tempoPoints(root: XmlElement): readonly ArdourTempoPoint[] {
	const map = childElement(root, 'TempoMap');
	if (!map) throw new RangeError('The Ardour session has no tempo map.');
	if (map.attributes['superclocks-per-second'] !== String(ARDOUR_SUPERCLOCK_RATE)
		|| childElement(map, 'MusicTimes')?.children.length) throw new RangeError('Unsupported Ardour tempo map or music-time anchors.');
	const nodes = childElements(childElement(map, 'Tempos') ?? map, 'Tempo');
	const values = nodes.map(({ attributes }) => {
		const quarter = /^(\d+):(\d+)$/u.exec(attributes.quarters ?? '');
		const subdivision = Number(quarter?.[2]);
		const tick = Number(quarter?.[1]) * ARDOUR_TICKS_PER_QUARTER + subdivision;
		const superclock = Number(attributes.sclock);
		const noteType = Number(attributes['note-type']);
		const npm = Number(attributes.npm);
		const endNpm = Number(attributes.enpm ?? npm);
		const bpm = npm * 4 / noteType;
		const endBpm = endNpm * 4 / noteType;
		const omega = attributes.omega === undefined ? undefined : Number(attributes.omega);
		if (!Number.isSafeInteger(tick) || subdivision >= ARDOUR_TICKS_PER_QUARTER || !isSafeIntegerInRange(superclock, 0) || !isSafeIntegerInRange(noteType, 1, 255)
			|| !(bpm > 0 && bpm <= 1000 && endBpm > 0 && endBpm <= 1000) || omega !== undefined && !Number.isFinite(omega)) {
			throw new RangeError('Invalid Ardour tempo point.');
		}
		const period = (value: number) => Math.trunc(rounded(ARDOUR_SUPERCLOCK_RATE * (60 / value)) * noteType / 4);
		return { tick, superclock, period: period(npm), endPeriod: period(endNpm), bpm, omega,
			continuing: ['1', 'yes', 'true'].includes(attributes.continuing ?? attributes.clamped ?? '') };
	});
	if (values[0]?.tick !== 0 || values[0].superclock !== 0) throw new RangeError('Ardour tempo anchors must begin at zero.');
	return values.map((value, index) => {
		const next = values[index + 1];
		if (next && (next.tick <= value.tick || next.superclock <= value.superclock)) throw new RangeError('Ardour tempo anchors must increase.');
		const endPeriod = value.continuing && next ? next.period : value.endPeriod;
		const ramp = value.period !== value.endPeriod;
		if (ramp && !next && value.omega !== 0) throw new RangeError('An Ardour tempo ramp needs a following anchor.');
		const omega = ramp && next ? value.omega ?? (1 / endPeriod - 1 / value.period) * ARDOUR_TICKS_PER_QUARTER / (next.tick - value.tick) : 0;
		const point = { tick: value.tick, superclock: value.superclock, period: value.period, bpm: value.bpm, omega };
		if (next && Math.abs(superclockOnSegment(point, next.tick) - next.superclock) > 1) {
			throw new RangeError('Inconsistent Ardour tempo anchors.');
		}
		return point;
	});
}

export function createArdourSessionTime(root: XmlElement, sampleRate: number) {
	let tempo: ArdourTempoClock | undefined;
	let tempoProblem: string | undefined;
	try { tempo = createArdourTempoClock(tempoPoints(root)); }
	catch (error) {
		if (!(error instanceof RangeError)) throw error;
		tempoProblem = error.message;
	}
	const beatClock = () => {
		if (!tempo) throw new ArdourBeatClockUnavailableError(tempoProblem ?? 'Ardour beat positions require a tempo map.');
		return tempo;
	};
	const position = (value: string | undefined): Rational => {
		const match = /^([ab])?(\d+)$/u.exec(value ?? '');
		const count = Number(match?.[2]);
		if (!Number.isSafeInteger(count)) throw new RangeError('Invalid Ardour time position.');
		if (match?.[1] === 'b') return beatClock().atTick(count);
		return divideRationals(count, match?.[1] === 'a' ? ARDOUR_SUPERCLOCK_RATE : sampleRate);
	};
	const duration = (value: string, origin: Rational, direction: 'after' | 'before' = 'after'): Rational => {
		const match = /^([ab]?\d+)(?:@([ab]\d+))?$/u.exec(value);
		if (!match) throw new RangeError('Invalid Ardour time length.');
		const unit = match[1]!;
		if (!unit.startsWith('b')) return position(unit);
		const clock = beatClock();
		const anchor = match[2];
		const base = anchor?.startsWith('b') ? Number(anchor.slice(1)) : clock.tickAt(anchor ? position(anchor) : origin);
		const count = Number(unit.slice(1));
		if (!Number.isSafeInteger(base) || !Number.isSafeInteger(count)) throw new RangeError('Unsafe Ardour beat length.');
		const start = clock.atTick(base);
		return direction === 'after' ? subtractRationals(clock.atTick(base + count), start)
			: subtractRationals(start, clock.atTick(base - count));
	};
	return { tempo, tempoProblem, position, duration };
}

export type ArdourSessionTime = ReturnType<typeof createArdourSessionTime>;
