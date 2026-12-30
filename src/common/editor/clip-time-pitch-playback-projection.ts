/* SPDX-License-Identifier: AGPL-3.0-only */

import { readClipLoop } from './audio-clip-loop.ts';
import {
	resolveRuntimeClipProjection,
	resolveRuntimeProjectProjection,
	type RuntimeClipProject,
	type RuntimeClipProjection,
	type RuntimePersistedClip,
	type RuntimeProjectProjection,
} from './runtime-clip-projection.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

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
	if (typeof sourceRate !== 'number' || !isSafeIntegerInRange(sourceRate, 1)) {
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
	const inventory = project.sources;
	if (!Array.isArray(inventory)) return resolveRuntimeProjectProjection(project);
	let sources: ReturnType<typeof indexPlaybackSources> | undefined;
	return resolveRuntimeProjectProjection(project, (clip, sampleRate) => {
		if (!needsEffectivePlaybackSpeed(clip)) return undefined;
		const source = (sources ??= indexPlaybackSources(inventory)).get(clip.sourceId);
		return source && effectivePlaybackSpeed(clip, sampleRate, source.sampleRate);
	});
}

function indexPlaybackSources(inventory: readonly unknown[]) {
	const sources = new Map<unknown, Readonly<{ id: unknown; sampleRate?: unknown }>>();
	for (const source of inventory) {
		if (source && typeof source === 'object' && 'id' in source) sources.set(source.id, source);
	}
	return sources;
}
