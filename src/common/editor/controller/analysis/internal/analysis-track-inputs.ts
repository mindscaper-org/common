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

/** Preserve clip racks and graph latency while bounding their media preparation. */
export function projectAnalysisMasterRangeInputs(project: AnalysisRenderProject, endFrame: number):
	Readonly<{ inventory: AnalysisSourceInventory; cacheClipIds: readonly string[] }> | null {
	if (!project.sources || !project.clips || !project.sampleRate || !project.clips.every(hasSourceReference)) return null;
	const clipIds = analysisClipIdsBeforeEnd(project, endFrame);
	if (clipIds.size === project.clips.length) return null;
	const clips = project.clips.filter(clip => clipIds.has(clip.id));
	return { inventory: { sources: project.sources, clips }, cacheClipIds: clips.map(clip => clip.id) };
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
	const clipIds = analysisClipIdsBeforeEnd({ ...project, clips: relevant }, endFrame);
	const clips = relevant.filter(clip => clipIds.has(clip.id));
	if (!clips.every(hasSourceReference)) return null;
	return {
		inventory: { sources: project.sources, clips },
		project: { ...project, clips, tracks: project.tracks.map(track => track.clipIds
			? { ...track, clipIds: track.clipIds.filter(id => clipIds.has(id)) } : track) },
	};
}

function hasSourceReference(clip: AnalysisRenderClip): clip is AnalysisRenderClip & { readonly id: string; readonly sourceId: string } {
	return typeof clip.id === 'string' && typeof clip.sourceId === 'string';
}

function analysisClipIdsBeforeEnd(project: AnalysisRenderProject, endFrame: number): ReadonlySet<string | undefined> {
	// Retain the full prefix because the engine can extend pre-roll for effect history.
	// Lookahead adds output latency but the scheduler still stops at the exclusive end.
	const runtime = resolveRuntimeProjectProjection(project);
	return new Set(runtime.clips.filter(clip => clip.timelineStartFrame < endFrame).map(clip => clip.id));
}
