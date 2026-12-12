/* SPDX-License-Identifier: AGPL-3.0-only */

import { clipContentRange } from '../../clip-content-range.ts';
import { resolveRuntimeClipProjection, type RuntimeClipProject } from '../../runtime-clip-projection.ts';
import { createVisibleVideoTrackPredicate } from '../../video-track-visibility.js';
import { resolveVideoExportRange } from '../../video-export.js';

/** Source readiness follows the delivered picture, while audio retains its effect pre-roll inputs. */
export function videoExportSourceInventory(
	project: RuntimeClipProject, requestedRange: unknown, includeAudio: boolean,
): Readonly<{ project: RuntimeClipProject; pictureClipIds: ReadonlySet<string> }> {
	const range = requestedRange === 'project' ? null : resolveVideoExportRange({
		sampleRate: project.sampleRate, clips: [], selection: project.selection, loop: project.loop,
	}, requestedRange);
	const tracks = (project.tracks ?? []) as readonly Readonly<Record<string, unknown>>[];
	const visible = createVisibleVideoTrackPredicate(tracks);
	const pictureOwners = new Set(tracks.filter(track => visible(track))
		.flatMap(track => Array.isArray(track.clipIds) ? track.clipIds.map(String) : []));
	const pictureClipIds = new Set<string>();
	const contentProject = { ...project, sampleRate: Number(project.sampleRate) };
	const clips = (project.clips ?? []).filter(clip => {
		if (clip.kind === 'audio') return includeAudio;
		const video = clip.kind === 'video';
		if (!video && clip.kind !== 'image' && clip.kind !== 'still' && clip.kind !== 'generator') return true;
		if (!pictureOwners.has(String(clip.id))) return false;
		if (range) {
			const resolved = video ? resolveRuntimeClipProjection(project, clip) : null;
			const bounds = resolved ? { startFrame: resolved.timelineStartFrame, endFrame: resolved.timelineEndFrame }
				: clipContentRange(contentProject, clip);
			if (bounds && (bounds.endFrame <= range.startFrame || bounds.startFrame >= range.endFrame)) return false;
		}
		if (video) pictureClipIds.add(String(clip.id));
		return true;
	});
	return Object.freeze({ project: { ...project, clips }, pictureClipIds });
}
