/* SPDX-License-Identifier: AGPL-3.0-only */

import type { FrameRange } from './audio-clip-overlap.ts';
import { clipFadeShapeGain, type ClipFadeShape } from './clip-fade-shape.ts';
import { clamp as clampNumber } from '../foundation/number-clamp.ts';

export type ClipFadeEdge = 'in' | 'out';

export interface ClipTransitionGainOptions {
	readonly fadeInFrames: number;
	readonly fadeOutFrames: number;
	readonly fadeInShape?: ClipFadeShape;
	readonly fadeOutShape?: ClipFadeShape;
	readonly crossfadeInRanges: readonly FrameRange[];
	readonly crossfadeOutRanges: readonly FrameRange[];
}

interface AuthoredFadeFields {
	readonly fadeInFrames?: number;
	readonly fadeOutFrames?: number;
	readonly fadeInShape?: ClipFadeShape;
	readonly fadeOutShape?: ClipFadeShape;
}

/** Only a newly added fade gets the S-curve default; old unshaped fades stay linear. */
export function shapesForNewClipFades(
	before: AuthoredFadeFields,
	changes: AuthoredFadeFields,
): Readonly<{ fadeInShape?: 2; fadeOutShape?: 2 }> {
	return {
		...((before.fadeInFrames ?? 0) === 0 && (changes.fadeInFrames ?? 0) > 0
			&& before.fadeInShape === undefined && changes.fadeInShape === undefined && { fadeInShape: 2 as const }),
		...((before.fadeOutFrames ?? 0) === 0 && (changes.fadeOutFrames ?? 0) > 0
			&& before.fadeOutShape === undefined && changes.fadeOutShape === undefined && { fadeOutShape: 2 as const }),
	};
}

/** An absent shape retains the linear gain of projects saved before shape handles. */
export function evaluateClipFadeAt(
	frame: number,
	durationFrames: number,
	fadeFrames: number,
	edge: ClipFadeEdge,
	shape?: ClipFadeShape,
): number {
	if (!(fadeFrames > 0)) return 1;
	const progress = edge === 'in'
		? clampNumber(frame / fadeFrames, 0, 1)
		: clampNumber((durationFrames - frame) / fadeFrames, 0, 1);
	return clipFadeShapeGain(progress, shape);
}

/** Evaluate all automatic crossfades on one edge; the quietest active overlap wins. */
export function evaluateClipCrossfadeAt(
	frame: number,
	ranges: readonly FrameRange[],
	edge: ClipFadeEdge,
	shape: ClipFadeShape = 1,
): number {
	let gain = 1;
	for (const [start, end] of ranges) {
		if (frame < start || frame > end) continue;
		const progress = end > start ? (frame - start) / (end - start) : 1;
		const base = edge === 'in'
			? progress >= 1 ? 1 : Math.sin(progress * Math.PI / 2)
			: progress >= 1 ? 0 : Math.cos(progress * Math.PI / 2);
		const value = typeof shape === 'number' ? base ** shape
			: clipFadeShapeGain(edge === 'in' ? progress : 1 - progress, shape);
		gain = Math.min(gain, clampNumber(value, 0, 1));
	}
	return gain;
}

/** A crossfade consumes the authored fade on that edge, matching the design system. */
export function evaluateClipEdgeGainAt(
	frame: number,
	durationFrames: number,
	fadeFrames: number,
	crossfadeRanges: readonly FrameRange[],
	edge: ClipFadeEdge,
	shape?: ClipFadeShape,
): number {
	if (crossfadeRanges.length > 0) return evaluateClipCrossfadeAt(frame, crossfadeRanges, edge, shape ?? 1);
	return evaluateClipFadeAt(frame, durationFrames, fadeFrames, edge, shape);
}

/** Evaluate both clip edges at one local frame without choosing a sampling strategy. */
export function evaluateClipTransitionGainAt(
	frame: number,
	durationFrames: number,
	options: ClipTransitionGainOptions,
): number {
	return evaluateClipEdgeGainAt(
		frame,
		durationFrames,
		options.fadeInFrames,
		options.crossfadeInRanges,
		'in',
		options.fadeInShape,
	) * evaluateClipEdgeGainAt(
		frame,
		durationFrames,
		options.fadeOutFrames,
		options.crossfadeOutRanges,
		'out',
		options.fadeOutShape,
	);
}
