/* SPDX-License-Identifier: AGPL-3.0-only */

import { itemNavigationClipGeometry } from './item-navigation-geometry.ts';
import { visibleNavigationTracks } from '../audacity-visible-navigation-tracks.ts';
import type { ControllerProject } from '../controller/track-audio/track-domain-types.ts';
import { clamp } from '../../foundation/number-clamp.ts';

/** Compare authored items in one clock before choosing the adjacent item. */
export function relativeNavigationClipId(
	project: ControllerProject | null | undefined,
	selectedClipId: string | null | undefined,
	direction: number,
	folders: Parameters<typeof visibleNavigationTracks>[1] = null,
): string | null {
	if (!project?.clips.length) return null;
	const visibleClipIds = new Set(visibleNavigationTracks(project.tracks, folders)
		.flatMap(track => track.clipIds ?? []));
	const clips = project.clips.filter(clip => visibleClipIds.has(clip.id)).map(clip => ({
		id: clip.id,
		startFrame: itemNavigationClipGeometry(project, clip).timelineStartFrame,
	})).sort((left, right) => left.startFrame - right.startFrame
		|| (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
	const index = clips.findIndex(clip => clip.id === selectedClipId);
	return index < 0 ? clips[0]?.id ?? null : clips[clamp(index + direction, 0, clips.length - 1)]?.id ?? null;
}
