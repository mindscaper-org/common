/* SPDX-License-Identifier: AGPL-3.0-only */

import { requireStableCommandId } from './shared-runtime.js';
import { compareNumbersAscending } from '../../foundation/number-order.ts';

type ClipGeometry = Readonly<{ timelineStartFrame: number; durationFrames: number }>;
type Range = Readonly<{ startFrame: number; endFrame: number }>;

/** Nyquist keeps existing interior split positions that still fall within the result. */
export function effectReplacementBoundaries(
	clips: readonly ClipGeometry[],
	range: Range,
	frameCount: number,
): number[] {
	const last = Math.min(range.endFrame, range.startFrame + frameCount);
	const boundaries = new Set<number>();
	for (const { timelineStartFrame, durationFrames } of clips) {
		const end = timelineStartFrame + durationFrames;
		if (timelineStartFrame > range.startFrame && timelineStartFrame < last) boundaries.add(timelineStartFrame - range.startFrame);
		if (end > range.startFrame && end < last) boundaries.add(end - range.startFrame);
	}
	return [...boundaries].sort(compareNumbersAscending);
}

/** Split the rendered source into adjacent, nonduplicating views of its PCM. */
export function effectReplacementSourceClips(
	clips: readonly ClipGeometry[],
	range: Range,
	source: Readonly<{ id: string; frameCount: number }>,
	firstClipId: string,
	splitIds: readonly string[] | undefined,
) {
	const offsets = [0, ...(splitIds === undefined ? [] : effectReplacementBoundaries(clips, range, source.frameCount))];
	if (splitIds !== undefined && (!Array.isArray(splitIds) || splitIds.length !== offsets.length - 1)) {
		throw new RangeError('Effect replacement no longer matches the clip boundaries.');
	}
	return offsets.map((start, index) => {
		const duration = (offsets[index + 1] ?? source.frameCount) - start;
		return {
			id: index === 0 ? firstClipId : String(requireStableCommandId(splitIds?.[index - 1], 'replacement split clip')),
			sourceId: source.id,
			timelineStartFrame: range.startFrame + start,
			sourceStartFrame: start, sourceDurationFrames: duration, durationFrames: duration,
		};
	});
}
