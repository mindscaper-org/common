/* SPDX-License-Identifier: AGPL-3.0-only */

import { findPartialClipOverlaps } from '../../audio-clip-overlap.ts';
import { isUnboundInterchangeAudioSource } from '../../audio-media-kind.ts';

interface FadeEdgeClip {
	readonly id: string;
	readonly sourceId?: string;
	readonly timelineStartFrame: number;
	readonly durationFrames: number;
}

/** Identify the authored edges whose gain is also controlled by an automatic crossfade. */
export function crossfadedClipFadeEdges(clips: readonly FadeEdgeClip[],
	sourceLookup?: ReadonlyMap<string, Parameters<typeof isUnboundInterchangeAudioSource>[0]>): ReadonlySet<string> {
	const edges = new Set<string>();
	const participants = sourceLookup ? clips.filter(clip => !clip.sourceId
		|| !isUnboundInterchangeAudioSource(sourceLookup.get(clip.sourceId))) : clips;
	for (const overlap of findPartialClipOverlaps(participants, {
		id: clip => clip.id,
		startFrame: clip => clip.timelineStartFrame,
		durationFrames: clip => clip.durationFrames,
	})) {
		edges.add(`${overlap.left.id}:out`);
		edges.add(`${overlap.right.id}:in`);
	}
	return edges;
}
