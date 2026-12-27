/* SPDX-License-Identifier: AGPL-3.0-only */

import { readClipLoop } from './audio-clip-loop.ts';
import {
	brandRuntimeProjectProjection,
	resolveRuntimeClipProjection,
	resolveRuntimeProjectProjection,
	type RuntimeClipProject,
	type RuntimeClipProjection,
	type RuntimePersistedClip,
	type RuntimeProjectProjection,
} from './runtime-clip-projection.ts';

/** Authored warp segments own pitch; linked Pitch edits their audible rate. */
export function clipPitchEditingAvailable(clip: Readonly<{ warpMap?: unknown; linkPitchAndTempo?: unknown }>): boolean {
	return clip.warpMap == null || clip.linkPitchAndTempo === true;
}

/** Beat extent owns programme duration; the persisted scalar is only an edit setting. */
export function clipTimePitchPlaybackProjection<Clip extends RuntimePersistedClip>(
	project: RuntimeClipProject,
	clip: Clip,
	source: Readonly<{ sampleRate?: unknown }>,
): Clip {
	if (!needsEffectivePlaybackSpeed(clip)) return clip;
	const resolved = resolveRuntimeClipProjection(project, clip);
	return Object.freeze({ ...clip, ...resolved, speedRatio: effectivePlaybackSpeed(resolved, project.sampleRate!, source.sampleRate) });
}

function needsEffectivePlaybackSpeed(clip: RuntimePersistedClip): boolean {
	return clip.kind === 'audio' && clip.anchor === 'musical' && clip.musicalExtent === 'beat'
		&& clip.linkPitchAndTempo !== true && clip.warpMap == null && !readClipLoop(clip);
}

function effectivePlaybackSpeed(clip: RuntimeClipProjection, sampleRate: number, sourceRate: unknown): number {
	if (typeof sourceRate !== 'number' || !Number.isSafeInteger(sourceRate) || sourceRate < 1) {
		throw new RangeError('The musical clip source sample rate is unavailable.');
	}
	const speedRatio = (clip.sourceDurationFrames / sourceRate) / (clip.durationFrames / sampleRate);
	if (!Number.isFinite(speedRatio) || speedRatio <= 0) throw new RangeError('Invalid musical clip playback rate.');
	return speedRatio;
}

/** Publish the same effective scalar to the engine that cache preparation receives. */
export function resolveTimePitchPlaybackProject<Project extends RuntimeClipProject>(
	project: Project,
): RuntimeProjectProjection<Project> {
	const resolved = resolveRuntimeProjectProjection(project);
	const inventory = project.sources;
	if (!Array.isArray(inventory)) return resolved;
	let sources: ReturnType<typeof indexPlaybackSources> | undefined;
	let changed = false;
	const clips = resolved.clips.map(clip => {
		if (!needsEffectivePlaybackSpeed(clip)) return clip;
		const source = (sources ??= indexPlaybackSources(inventory)).get(clip.sourceId);
		if (!source) return clip;
		changed = true;
		return Object.freeze({ ...clip, speedRatio: effectivePlaybackSpeed(clip, resolved.sampleRate!, source.sampleRate) });
	});
	return changed ? brandRuntimeProjectProjection({ ...resolved, clips: Object.freeze(clips) }) : resolved;
}

function indexPlaybackSources(inventory: readonly unknown[]) {
	const sources = new Map<unknown, Readonly<{ id: unknown; sampleRate?: unknown }>>();
	for (const source of inventory) {
		if (source && typeof source === 'object' && 'id' in source) sources.set(source.id, source);
	}
	return sources;
}
