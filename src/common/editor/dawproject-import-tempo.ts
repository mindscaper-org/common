/* SPDX-License-Identifier: AGPL-3.0-only */
import type { DawprojectTimeUnit } from './dawproject-format.ts';

export interface DawprojectTempoPoint {
	readonly time: number;
	readonly bpm: number;
	readonly linear: boolean;
}

export interface DawprojectTempoAnchor {
	readonly beat: number;
	readonly second: number;
	readonly bpm: number;
	/** BPM change per unit of the authored clock. */
	readonly slope: number;
}

/** Index both axes from the arrangement origin, including authored preroll. */
export function createDawprojectTempoClock(input: readonly DawprojectTempoPoint[], unit: DawprojectTimeUnit, transportBpm: number) {
	const firstNonnegative = input.findIndex(point => point.time >= 0);
	const originIndex = firstNonnegative < 0 ? input.length : firstNonnegative;
	const previous = input[originIndex - 1], following = input[originIndex];
	const origin: DawprojectTempoPoint = previous?.linear && following ? {
		time: 0, bpm: previous.bpm + (following.bpm - previous.bpm) * (-previous.time / (following.time - previous.time)), linear: true,
	} : { time: 0, bpm: previous?.bpm ?? transportBpm, linear: false };
	const points = following?.time === 0 ? input : [...input.slice(0, originIndex), origin, ...input.slice(originIndex)];
	const slopes = points.map((point, index) => {
		const next = points[index + 1];
		return point.linear && next ? (next.bpm - point.bpm) / (next.time - point.time) : 0;
	});
	const otherAxis: number[] = [];
	otherAxis[originIndex] = 0;
	const interval = (index: number) => {
		const point = points[index]!;
		const span = points[index + 1]!.time - point.time;
		return unit === 'beats' ? beatRampSeconds(span, point.bpm, slopes[index]!) : secondRampBeats(span, point.bpm, slopes[index]!);
	};
	for (let index = originIndex; index + 1 < points.length; index++) otherAxis[index + 1] = otherAxis[index]! + interval(index);
	for (let index = originIndex - 1; index >= 0; index--) otherAxis[index] = otherAxis[index + 1]! - interval(index);
	const anchors: DawprojectTempoAnchor[] = points.map((point, index) => ({
		beat: unit === 'beats' ? point.time : otherAxis[index]!,
		second: unit === 'seconds' ? point.time : otherAxis[index]!,
		bpm: point.bpm,
		slope: slopes[index]!,
	}));
	const changes = anchors.filter((anchor, index) => {
		const previous = anchors[index - 1];
		return anchor.slope !== 0 || !previous?.slope && anchor.bpm !== (previous?.bpm ?? transportBpm);
	});
	const active = (axis: 'beat' | 'second', time: number) => anchors[afterPosition(anchors, axis, time) - 1];
	return {
		anchors: anchors.slice(originIndex),
		tempoVaries(fromBeat: number, toBeat: number): boolean {
			const next = changes[afterPosition(changes, 'beat', fromBeat)];
			return Boolean(active('beat', fromBeat)?.slope || next && next.beat < toBeat);
		},
		maximumTimingCurvature(anchor: DawprojectTempoAnchor, fromBeat: number, toBeat: number): number {
			const from = unit === 'beats' ? fromBeat - anchor.beat : secondAtBeat(fromBeat) - anchor.second;
			const to = unit === 'beats' ? toBeat - anchor.beat : secondAtBeat(toBeat) - anchor.second;
			const minimumTempo = Math.min(anchor.bpm + anchor.slope * from, anchor.bpm + anchor.slope * to);
			// Bound the deviation of the held secant from the native seconds-versus-beats function.
			return unit === 'beats' ? 60 * Math.abs(anchor.slope) / minimumTempo ** 2
				: 3_600 * Math.abs(anchor.slope) / minimumTempo ** 3;
		},
		secondAtBeat, beatAtSecond,
	};

	function secondAtBeat(beat: number): number {
		const anchor = active('beat', beat);
		if (!anchor) return anchors[0]!.second + 60 * (beat - anchors[0]!.beat) / transportBpm;
		const delta = beat - anchor.beat;
		return anchor.second + (unit === 'beats' ? beatRampSeconds(delta, anchor.bpm, anchor.slope)
			: secondRampSeconds(delta, anchor.bpm, anchor.slope));
	}

	function beatAtSecond(second: number): number {
		const anchor = active('second', second);
		if (!anchor) return anchors[0]!.beat + (second - anchors[0]!.second) * transportBpm / 60;
		const delta = second - anchor.second;
		return anchor.beat + (unit === 'seconds' ? secondRampBeats(delta, anchor.bpm, anchor.slope)
			: beatRampBeats(delta, anchor.bpm, anchor.slope));
	}
}

export type DawprojectTempoClock = ReturnType<typeof createDawprojectTempoClock>;

function afterPosition(anchors: readonly DawprojectTempoAnchor[], axis: 'beat' | 'second', time: number): number {
	let low = 0, high = anchors.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (anchors[middle]![axis] <= time) low = middle + 1;
		else high = middle;
	}
	return low;
}

function beatRampSeconds(beats: number, bpm: number, slope: number): number {
	return slope ? 60 * Math.log1p(slope * beats / bpm) / slope : 60 * beats / bpm;
}

function beatRampBeats(seconds: number, bpm: number, slope: number): number {
	return slope ? bpm * Math.expm1(slope * seconds / 60) / slope : seconds * bpm / 60;
}

function secondRampBeats(seconds: number, bpm: number, slope: number): number {
	return seconds * (bpm + slope * seconds / 2) / 60;
}

function secondRampSeconds(beats: number, bpm: number, slope: number): number {
	return 120 * beats / (bpm + Math.sqrt(bpm ** 2 + 120 * slope * beats));
}
