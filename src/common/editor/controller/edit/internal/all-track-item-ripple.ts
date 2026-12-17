/* SPDX-License-Identifier: AGPL-3.0-only */

import { mergeEditingRanges, resolveEditingSelection, type EditingAuthorityProject } from '../../../commands/editing-selection-authority.ts';
import type { AudioEditorCommand } from '../../../commands/protocol.ts';
import { isRecord, selectedLabelsForProject, type SelectedLabelState } from '../../../label-clipboard-selection.ts';
import { resolveRuntimeTimelineAnnotationsInDocumentOrder, type RuntimeTimelineAnnotationProject } from '../../../runtime-timeline-annotation-projection.ts';
import { timelineMarkerGroupId } from '../../../timeline-marker-groups.ts';

type FrameRange = Readonly<{ startFrame: number; endFrame: number }>;
interface SelectedItems {
	readonly ranges: ReturnType<typeof mergeEditingRanges>;
	readonly removal: readonly AudioEditorCommand[];
}

/** Separate selected items from a genuine drawn range, even when focus gives a label a time extent. */
export function allTrackRippleItems(
	project: EditingAuthorityProject,
	state: Readonly<SelectedLabelState & { selectedClipId: string | null }>,
	hasTimeRange: boolean,
): SelectedItems | null {
	const selectedLabels = selectedLabelsForProject(project, state);
	const selectedLabelIds = new Map<string, Set<string>>();
	for (const { trackId, labelId } of selectedLabels) {
		const ids = selectedLabelIds.get(trackId) ?? new Set<string>();
		ids.add(labelId);
		selectedLabelIds.set(trackId, ids);
	}
	const selectedAnnotations = new Set(project.selection?.annotationIds ?? []);
	const clipSelection = !hasTimeRange || selectedAnnotations.size || selectedLabels.length
		? resolveEditingSelection(project, { selection: { clipIds: project.selection?.clipIds ?? [] }, selectedClipId: hasTimeRange ? null : state.selectedClipId }) : null;
	const clipIds = new Set(clipSelection?.kind === 'clips' ? clipSelection.clipIds : []);
	if (!selectedLabels.length && !selectedAnnotations.size && !clipIds.size) return null;

	const ranges: FrameRange[] = clipSelection?.kind === 'clips' ? [...clipSelection.ranges] : [];
	const removal: AudioEditorCommand[] = selectedLabels.map(ref => ({ type: 'label/remove', ...ref }));
	for (const track of project.tracks) {
		const ids = selectedLabelIds.get(track.id);
		const labels: readonly unknown[] = 'labels' in track && Array.isArray(track.labels) ? track.labels : [];
		if (!ids) continue;
		for (const label of labels) if (isRecord(label) && typeof label.id === 'string' && ids.has(label.id)
			&& typeof label.startFrame === 'number' && typeof label.endFrame === 'number') {
			ranges.push({ startFrame: label.startFrame, endFrame: label.endFrame });
		}
	}
	const annotations = 'timelineAnnotations' in project && Array.isArray(project.timelineAnnotations)
		? resolveRuntimeTimelineAnnotationsInDocumentOrder(project as unknown as RuntimeTimelineAnnotationProject)
			.filter(({ sequenceId }) => !project.primarySequenceId || sequenceId === project.primarySequenceId) : [];
	const groupIds = new Set(project.clips.filter(clip => clipIds.has(clip.id)).map(clip => clip.groupId));
	for (const annotation of annotations) if (selectedAnnotations.has(annotation.id)) groupIds.add(timelineMarkerGroupId(annotation));
	groupIds.delete(null);
	groupIds.delete(undefined);
	for (const clip of project.clips) if (!clipIds.has(clip.id) && groupIds.has(clip.groupId)
		&& typeof clip.timelineStartFrame === 'number' && typeof clip.durationFrames === 'number') {
		ranges.push({ startFrame: clip.timelineStartFrame, endFrame: clip.timelineStartFrame + clip.durationFrames });
	}
	const annotationIds: string[] = [];
	for (const annotation of annotations) if (selectedAnnotations.has(annotation.id) || groupIds.has(timelineMarkerGroupId(annotation))) {
		annotationIds.push(annotation.id);
		ranges.push({ startFrame: annotation.timelineStartFrame, endFrame: annotation.timelineEndFrame });
	}
	if (annotationIds.length) removal.push({ type: 'timeline-annotation/remove-many', annotationIds });
	return { ranges: mergeEditingRanges(ranges.filter(({ startFrame, endFrame }) => endFrame > startFrame)), removal };
}
