/* SPDX-License-Identifier: AGPL-3.0-only */

import { clipNeedsTimePitchRender } from '../../clip-time-pitch-cache-plan.js';
import { clipTimePitchPlaybackProjection } from '../../clip-time-pitch-playback-projection.ts';
import { resolveExportRange } from '../../export.js';
import { projectForRuntimeConsumers } from '../../project-current-runtime.ts';
import type { RuntimeClipProject } from '../../runtime-clip-projection.ts';
import type { EditorExportSettings } from './export-settings.ts';

export type RecoverOfflineExportSources = (signal: AbortSignal, sourceIds: ReadonlySet<string>) => Promise<void>;

interface SourceInventoryProject extends RuntimeClipProject {
	readonly sources?: readonly Readonly<{ id: unknown; sampleRate?: unknown }>[];
}

type SourceInventorySettings = Pick<EditorExportSettings, 'range' | 'masteringSequenceId'>
	& Partial<Pick<EditorExportSettings, 'mode' | 'binaural' | 'earLayout' | 'renderAsLoop'>>;

/**
 * Inputs beginning at or after the delivered endpoint cannot enter its mix or
 * effect tail. Keep all earlier inputs for pre-roll, latency and sidechains.
 * Contiguous selection mixes use the same clip IDs for media and cache admission.
 * Other delivery forms retain their existing full-project cache dependencies.
 */
export function audioExportSourceInventory<Project extends SourceInventoryProject>(
	project: Project,
	settings: SourceInventorySettings,
): Readonly<{ inventory: Project; timePitchClipIds?: readonly string[] }> {
	if (settings.range == null || settings.range === 'project' || settings.masteringSequenceId) return { inventory: project };
	const resolved = projectForRuntimeConsumers(project);
	const { endFrame } = resolveExportRange(resolved, settings.range);
	const scopeTimePitch = settings.mode === 'mix' && settings.range !== 'loop' && !settings.renderAsLoop
		&& !settings.binaural && !settings.earLayout && resolved.clips.every(clip => typeof clip.id === 'string');
	const sources = scopeTimePitch ? null : new Map((project.sources ?? []).map(source => [source.id, source]));
	const neededIds = new Set(resolved.clips.filter(clip => {
		if (clip.timelineStartFrame < endFrame) return true;
		if (!sources) return false;
		const source = sources.get(clip.sourceId);
		return !source || Boolean(clipNeedsTimePitchRender(clipTimePitchPlaybackProjection(resolved, clip, source)));
	}).map(clip => clip.id));
	return {
		inventory: { ...project, clips: project.clips?.filter(clip => neededIds.has(clip.id)) },
		...(scopeTimePitch ? { timePitchClipIds: Object.freeze([...neededIds].filter(id => typeof id === 'string')) } : {}),
	};
}
