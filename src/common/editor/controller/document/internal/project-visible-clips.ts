/* SPDX-License-Identifier: AGPL-3.0-only */

import { createClipIntervalIndex } from '../../../labeled-audio-clip-interval-index.ts';

interface ProjectedClipInterval {
	readonly id?: unknown;
	readonly timelineStartFrame: number;
	readonly durationFrames: number;
}

/** A one-off viewport uses a linear pass. Repeated viewports share an interval index. */
export function createVisibleClipQuery(clips: readonly ProjectedClipInterval[]) {
	let queried = false;
	let query: ReturnType<typeof createIndexedQuery> | undefined;
	return (startFrame: number, endFrame: number): readonly string[] => {
		if (queried) return (query ??= createIndexedQuery(clips))(startFrame, endFrame);
		queried = true;
		return clips.filter(clip => clip.timelineStartFrame < endFrame
			&& clip.timelineStartFrame + clip.durationFrames > startFrame).map(clip => String(clip.id));
	};
}

function createIndexedQuery(clips: readonly ProjectedClipInterval[]) {
	const ordered = clips.map(({ id, timelineStartFrame, durationFrames }, ordinal) => ({
		id: String(id), timelineStartFrame, durationFrames, ordinal,
	})).sort((left, right) => left.timelineStartFrame - right.timelineStartFrame);
	const select = createClipIntervalIndex(ordered, false);
	return (startFrame: number, endFrame: number) => select(startFrame, endFrame)
		.map(index => ordered[index]!).sort((left, right) => left.ordinal - right.ordinal).map(clip => clip.id);
}
