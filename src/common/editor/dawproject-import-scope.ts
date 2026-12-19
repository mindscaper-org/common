/* SPDX-License-Identifier: AGPL-3.0-only */

import type { DawprojectTimeUnit } from './dawproject-format.ts';
import type { DawprojectTimeResolver } from './dawproject-import-timeline.ts';

export interface Window {
	readonly start: number;
	readonly end: number | null;
}

export interface Scope {
	readonly unit: DawprojectTimeUnit;
	readonly trackId: string | null;
	/** The frame at local time zero. Always in step with `originBeat`. */
	readonly originFrame: number;
	readonly originBeat: number;
	readonly window: Window | null;
	readonly depth: number;
	readonly expanding: ReadonlySet<string>;
}

export function rootScope(unit: DawprojectTimeUnit): Scope {
	return { unit, trackId: null, originFrame: 0, originBeat: 0, window: null, depth: 0, expanding: new Set() };
}

/** The same origin read in another unit; both coordinates are kept in step. */
export function rebase(scope: Scope, unit: DawprojectTimeUnit, resolver: DawprojectTimeResolver): Scope {
	if (unit === scope.unit) return scope;
	return unit === 'seconds'
		? { ...scope, unit, originFrame: resolver.frameAtBeat(scope.originBeat) }
		: { ...scope, unit, originBeat: resolver.beatAtFrame(scope.originFrame) };
}

/** A scope in `unit` whose local time `anchorTime` falls on `anchorFrame`. */
export function anchoredScope(
	scope: Scope,
	unit: DawprojectTimeUnit,
	anchorFrame: number,
	anchorBeat: number,
	anchorTime: number,
	resolver: DawprojectTimeResolver,
): Scope {
	if (unit === 'seconds') {
		const originFrame = anchorFrame - Math.round(anchorTime * resolver.sampleRate);
		return { ...scope, unit, originFrame, originBeat: resolver.beatAtFrame(originFrame) };
	}
	const originBeat = anchorBeat - anchorTime;
	return { ...scope, unit, originBeat, originFrame: resolver.frameAtBeat(originBeat) };
}

export function frameOf(scope: Scope, time: number, resolver: DawprojectTimeResolver): number {
	return scope.unit === 'seconds'
		? scope.originFrame + Math.round(time * resolver.sampleRate)
		: resolver.frameAtBeat(scope.originBeat + time);
}

export function localTimeOf(scope: Scope, frame: number, resolver: DawprojectTimeResolver): number {
	return scope.unit === 'seconds'
		? (frame - scope.originFrame) / resolver.sampleRate
		: resolver.beatAtFrame(frame) - scope.originBeat;
}

export function intersect(outer: Window | null, inner: Window): Window | null {
	const start = outer ? Math.max(outer.start, inner.start) : inner.start;
	const end = outer?.end === null || outer?.end === undefined
		? inner.end
		: inner.end === null ? outer.end : Math.min(outer.end, inner.end);
	if (end !== null && end <= start) return null;
	return { start, end };
}

export function timeUnit(value: string | null): DawprojectTimeUnit | null {
	return value === 'beats' || value === 'seconds' ? value : null;
}
