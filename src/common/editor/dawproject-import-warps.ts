/* SPDX-License-Identifier: AGPL-3.0-only */

import { MAXIMUM_AUDIO_WARP_POINTS, normalizeAudioWarpMap, type AudioWarpMap } from './audio-warp-domain.ts';
import { rationalFromDouble } from './dawproject-format.ts';
import type { DawprojectAudioLoop, DawprojectLoopWindow } from './dawproject-import-loops.ts';
import { compareNumbersAscending } from '../foundation/number-order.ts';

export interface Warp {
	readonly time: number;
	readonly contentTime: number;
}

export interface DawprojectWarpClocks {
	readonly frameAt: (time: number) => number;
	readonly contentSeconds: (time: number) => number;
	readonly outerBreaks?: readonly number[];
	readonly contentBreaks?: readonly number[];
}

interface DawprojectWarpLoop {
	readonly sourceOffsetSeconds: number;
	readonly contentSpanSeconds: number;
	readonly loop?: DawprojectAudioLoop;
	readonly warpAnchors?: readonly Warp[];
}

/** A globally stretched period is a native loop. A variable-speed period retains its first forward pass. */
export function projectDawprojectWarpLoop(warps: readonly Warp[], window: DawprojectLoopWindow, start: number,
	localTimeAt: (frame: number) => number, clocks: DawprojectWarpClocks): DawprojectWarpLoop {
	const from = window.periodStartFrame + window.phaseFrames;
	const to = from + (window.firstEndFrame - start);
	const sourceAt = (frame: number) => clocks.contentSeconds(warpValue(warps, localTimeAt(frame)));
	const sourceOffsetSeconds = sourceAt(from);
	const contentSpanSeconds = sourceAt(to) - sourceOffsetSeconds;
	const period = collectDawprojectWarpAnchors(warps, localTimeAt(window.periodStartFrame),
		localTimeAt(window.periodStartFrame + window.periodFrames), clocks);
	if (period && window.endFrame > window.firstEndFrame) {
		const first = period[0]!, last = period.at(-1)!;
		const sourceDurationSeconds = last.contentTime - first.contentTime;
		if (period.every(point => Math.abs(point.contentTime - first.contentTime
			- sourceDurationSeconds * ((point.time - first.time) / (last.time - first.time))) <= 1e-8)) {
			return { sourceOffsetSeconds, contentSpanSeconds, loop: { sourceStartSeconds: first.contentTime,
				sourceDurationSeconds, periodFrames: window.periodFrames, offsetFrames: window.phaseFrames, endFrame: window.endFrame } };
		}
	}
	const firstPass = collectDawprojectWarpAnchors(warps, localTimeAt(from), localTimeAt(to), clocks);
	return { sourceOffsetSeconds, contentSpanSeconds, warpAnchors: firstPass?.map(point => ({ ...point, time: point.time + start - from })) };
}

export interface DawprojectWarpClipRange {
	readonly startFrame: number;
	readonly durationFrames: number;
	readonly sourceStartFrame: number;
	readonly sourceDurationFrames: number;
	readonly warpMap: AudioWarpMap;
	readonly clippedEof: boolean;
}

/** Trim against actual source extent by inverting the projected warp, not its average speed. */
export function dawprojectWarpClipRange(anchors: readonly Warp[], sourceRate: number, sourceFrameCount: number): DawprojectWarpClipRange | undefined {
	const first = anchors[0]!, last = anchors.at(-1)!;
	const sourceEndSeconds = sourceFrameCount / sourceRate;
	const zeroCrossing = first.contentTime < 0 ? Math.round(warpInverse(anchors, 0)) : first.time;
	const startFrame = Math.max(0, zeroCrossing);
	const clippedEof = last.contentTime > sourceEndSeconds;
	const endFrame = clippedEof ? Math.round(warpInverse(anchors, sourceEndSeconds)) : last.time;
	if (endFrame <= startFrame) return undefined;
	const sourceStartFrame = first.contentTime < 0 && startFrame === zeroCrossing ? 0
		: Math.max(0, Math.round(warpValue(anchors, startFrame) * sourceRate));
	const sourceEndFrame = clippedEof ? sourceFrameCount : Math.round(last.contentTime * sourceRate);
	if (sourceEndFrame <= sourceStartFrame) return undefined;
	const durationFrames = endFrame - startFrame;
	const points = [{ outer: 0, source: sourceStartFrame }, ...anchors.flatMap(point => {
		if (point.time <= startFrame || point.time >= endFrame) return [];
		const source = rationalFromDouble(point.contentTime * sourceRate);
		const exact = source.num / source.den;
		return exact > sourceStartFrame && exact < sourceEndFrame ? [{ outer: point.time - startFrame, source }] : [];
	}), { outer: durationFrames, source: sourceEndFrame }].map(point => ({ ...point, mode: 'forward' }));
	const warpMap = normalizeAudioWarpMap({ feature: 'audio-warp', points });
	return { startFrame, durationFrames, sourceStartFrame, sourceDurationFrames: sourceEndFrame - sourceStartFrame, warpMap, clippedEof };
}

/** Piecewise-linear content time at a warped time, extrapolating past the ends. */
export function warpValue(warps: readonly Warp[], time: number): number {
	const first = warps[0]!;
	const last = warps[warps.length - 1]!;
	if (time <= first.time) return interpolate(first, warps[1] ?? last, time);
	if (time >= last.time) return interpolate(warps[warps.length - 2] ?? first, last, time);
	let low = 0, high = warps.length - 1;
	while (high - low > 1) {
		const middle = (low + high) >>> 1;
		if (time <= warps[middle]!.time) high = middle;
		else low = middle;
	}
	return interpolate(warps[low]!, warps[high]!, time);
}

export function warpInverse(warps: readonly Warp[], contentTime: number): number {
	const inverted = warps.map((warp) => ({ time: warp.contentTime, contentTime: warp.time }));
	return warpValue(inverted, contentTime);
}

/** Include tempo breakpoints in both source and programme coordinates before changing clocks. */
export function collectDawprojectWarpAnchors(warps: readonly Warp[], start: number, end: number, clocks: DawprojectWarpClocks): readonly Warp[] | undefined {
	if (end <= start || warps.length > MAXIMUM_AUDIO_WARP_POINTS || warps.some((point, index) => {
		const previous = warps[index - 1];
		return !Number.isFinite(point.time) || !Number.isFinite(point.contentTime)
			|| previous && (previous.time >= point.time || previous.contentTime >= point.contentTime);
	})) return undefined;
	const anchors = new Set([start, end]);
	for (const time of [...warps.map(point => point.time), ...clocks.outerBreaks ?? []]) {
		if (start < time && time < end) anchors.add(time);
	}
	if (clocks.contentBreaks?.length) {
		const from = warpValue(warps, start), to = warpValue(warps, end);
		const inverse = warps.map(point => ({ time: point.contentTime, contentTime: point.time }));
		for (const content of clocks.contentBreaks) if (from < content && content < to) anchors.add(warpValue(inverse, content));
	}
	if (anchors.size > MAXIMUM_AUDIO_WARP_POINTS) return undefined;
	const mapped = [...anchors].sort(compareNumbersAscending).map(time => ({ time: clocks.frameAt(time),
		contentTime: clocks.contentSeconds(warpValue(warps, time)) }));
	if (mapped.some((point, index) => {
		const previous = mapped[index - 1];
		return !Number.isSafeInteger(point.time) || !Number.isFinite(point.contentTime)
			|| previous && (previous.time >= point.time || previous.contentTime >= point.contentTime);
	})) return undefined;
	return mapped;
}

function interpolate(from: Warp, to: Warp, time: number): number {
	const span = to.time - from.time;
	if (span === 0) return from.contentTime;
	return from.contentTime + (time - from.time) * (to.contentTime - from.contentTime) / span;
}
