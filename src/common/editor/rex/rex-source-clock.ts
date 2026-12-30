/* SPDX-License-Identifier: AGPL-3.0-only */

import { scaleSampleFrame } from '../timeline-time.ts';
import { REX_LOOP_EXTENSION } from './rex-loop-metadata.ts';
import { isNonArrayObject } from '../../foundation/non-array-object.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';
import { compareNumbersAscending } from '../../foundation/number-order.ts';

/** Slice positions are source frames and follow the same clock rewrite as clip trims. */
export function remappedRexLoopExtensions(
	source: Readonly<{ frameCount: number }> & Readonly<Record<string, unknown>>,
	inputClock: number, outputClock: number, outputFrames: number,
): Readonly<{ opaqueExtensions?: Readonly<Record<string, unknown>> }> {
	if (inputClock === outputClock) return {};
	const extensions = record(source.opaqueExtensions);
	const loop = record(extensions?.[REX_LOOP_EXTENSION]);
	if (!Array.isArray(loop?.sliceFrames)) return {};
	const frames = loop.sliceFrames.filter((frame: unknown): frame is number =>
		typeof frame === 'number' && isSafeIntegerInRange(frame, 0) && frame < source.frameCount);
	const sliceFrames = [...new Set(frames.map(frame =>
		Math.min(outputFrames - 1, scaleSampleFrame(frame, inputClock, outputClock))))].sort(compareNumbersAscending);
	return { opaqueExtensions: { ...extensions, [REX_LOOP_EXTENSION]: { ...loop, sliceFrames } } };
}

function record(value: unknown): Readonly<Record<string, unknown>> | null {
	return isNonArrayObject(value) ? value as Readonly<Record<string, unknown>> : null;
}
