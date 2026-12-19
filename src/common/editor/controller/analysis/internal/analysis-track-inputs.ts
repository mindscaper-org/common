/* SPDX-License-Identifier: AGPL-3.0-only */

import { resolveRuntimeProjectProjection, type RuntimePersistedClip } from '../../../runtime-clip-projection.ts';
import type { AnalysisRenderProject } from './analysis-renderer.ts';

export interface AnalysisRenderClip extends RuntimePersistedClip {
	readonly id?: string;
	readonly sourceId?: string;
}

export interface AnalysisSourceInventory {
	readonly sources: readonly Readonly<{ id: string; kind?: unknown }>[];
	readonly clips: readonly Readonly<{ sourceId: string; kind?: unknown }>[];
}

/** Use the same input inventory for admission, time-pitch preparation and scheduling. */
export function projectAnalysisTrackInputs<Project extends AnalysisRenderProject>(
	project: Project,
	trackIds: ReadonlySet<string>,
	endFrame: number,
): Readonly<{ project: Project; inventory: AnalysisSourceInventory }> | null {
	if (!project.sources || !project.clips || !project.sampleRate) return null;
	const tracks = project.tracks.filter(track => trackIds.has(track.id));
	if (tracks.some(track => !track.clipIds)) return null;
	const candidates = new Set(tracks.flatMap(track => track.clipIds ?? []));
	const relevant = project.clips.filter(clip => clip.id !== undefined && candidates.has(clip.id));
	// Retain the full prefix because the engine can extend pre-roll for effect history.
	// Inputs starting at the exclusive end never reach this offline mix.
	const runtime = resolveRuntimeProjectProjection({ ...project, clips: relevant });
	const clipIds = new Set(runtime.clips.filter(clip => clip.timelineStartFrame < endFrame).map(clip => clip.id));
	const clips = relevant.filter(clip => clipIds.has(clip.id));
	if (!clips.every((clip): clip is AnalysisRenderClip & { readonly sourceId: string } => typeof clip.sourceId === 'string')) return null;
	return {
		inventory: { sources: project.sources, clips },
		project: { ...project, clips, tracks: project.tracks.map(track => track.clipIds
			? { ...track, clipIds: track.clipIds.filter(id => clipIds.has(id)) } : track) },
	};
}
