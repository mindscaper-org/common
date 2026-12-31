/* SPDX-License-Identifier: AGPL-3.0-only */

import { audacityTrackRangeSelection, audacityToggledTrackSelection } from '../../audacity-track-selection.ts';
import { applyAudacityTrackScope } from '../../audacity-track-scope-selection.ts';

interface TrackHeaderSelectionController {
	getSnapshot(): Readonly<{ project: Readonly<{
		tracks?: readonly Readonly<{ id: string }>[];
		selection?: Readonly<{ startFrame: number; endFrame: number; trackIds?: readonly string[] }> | null;
	}> | null }>;
	readonly actions: { readonly timeline: {
		selectTrack(trackId: string | null): unknown;
		setExactSelection(startFrame: number, endFrame: number, details: Readonly<{ trackIds: readonly string[] }>): unknown;
		adjustSelection(startFrame: number, endFrame: number, details: Readonly<{ trackIds: readonly string[] }>, options: Readonly<{ snap: false }>): unknown;
	} };
}

/** Bind the existing panel's pointer and Enter selection callbacks to exact time bounds; a plain header drops the range. */
export function selectTrackFromHeader(controller: TrackHeaderSelectionController, trackId: string, mode: 'replace' | 'toggle' | 'range'): unknown {
	const project = controller.getSnapshot().project;
	if (!project?.tracks) return null;
	const input = { trackIds: project.tracks.map(track => track.id), focusedTrackId: trackId,
		selectedTrackIds: project.selection?.trackIds ?? [] };
	const trackIds = mode === 'range' ? audacityTrackRangeSelection(input) : audacityToggledTrackSelection(input, mode);
	controller.actions.timeline.selectTrack(trackIds.includes(trackId) ? trackId : trackIds[0] ?? null);
	return mode === 'replace' ? controller.actions.timeline.setExactSelection(0, 0, { trackIds })
		: applyAudacityTrackScope(project, trackIds, controller.actions.timeline.adjustSelection);
}
