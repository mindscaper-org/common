/* SPDX-License-Identifier: AGPL-3.0-only */

import type { DawprojectTimeUnit } from './dawproject-format.ts';
import type { DawprojectTimeResolver } from './dawproject-import-timeline.ts';

export interface DawprojectAudioLoop {
	readonly sourceStartSeconds: number;
	readonly sourceDurationSeconds: number;
	readonly periodFrames: number;
	readonly offsetFrames: number;
	readonly endFrame: number;
}

export interface DawprojectLoopWindow {
	readonly periodStartFrame: number;
	readonly sourceStartSeconds: number;
	readonly phaseFrames: number;
	readonly periodFrames: number;
	readonly firstEndFrame: number;
	readonly endFrame: number;
}

/** A native loop repeats one fixed-length sample window with an independent programme extent. */
export function dawprojectLoopWindow(window: Readonly<{ start: number; end: number | null }>,
	bounds: Readonly<{ start: number; end: number }>,
	clock: Readonly<{ originFrame: number; unit: DawprojectTimeUnit }>, resolver: DawprojectTimeResolver): DawprojectLoopWindow | undefined {
	const start = Math.max(0, window.start);
	const { end } = window;
	const periodFrames = bounds.end - bounds.start;
	const sourceStart = bounds.start - clock.originFrame;
	if (end === null || start >= end || start < bounds.start || periodFrames <= 0 || sourceStart < 0
		|| ![start, end, bounds.start, periodFrames, sourceStart].every(Number.isSafeInteger)) return undefined;
	if (clock.unit === 'beats' && changesDuringLoop(resolver, bounds.start, end)) return undefined;
	const phaseFrames = (start - bounds.start) % periodFrames;
	if (!Number.isSafeInteger(phaseFrames)) return undefined;
	return { periodStartFrame: bounds.start, sourceStartSeconds: sourceStart / resolver.sampleRate, phaseFrames, periodFrames,
		firstEndFrame: start + Math.min(end - start, periodFrames - phaseFrames), endFrame: end };
}

function changesDuringLoop(resolver: DawprojectTimeResolver, start: number, end: number): boolean {
	const from = resolver.beatAtFrame(start), to = resolver.beatAtFrame(end);
	if (resolver.tempoVaries) return resolver.tempoVaries(from, to);
	const beats = resolver.tempoChangeBeats ?? [];
	return beats.some(beat => beat > from && beat < to);
}
