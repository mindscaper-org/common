/* SPDX-License-Identifier: AGPL-3.0-only */

import { isAudioMediaKind } from './audio-media-kind.ts';
import type { Aup4ClipTiming } from './aup4-clip-timing.ts';

const geometryFields = [
	'timelineStartFrame', 'sourceStartFrame', 'sourceDurationFrames', 'durationFrames',
	'trimStartFrames', 'trimEndFrames', 'speedRatio', 'stretchToTempo',
] as const;

type Geometry = Readonly<Partial<Record<(typeof geometryFields)[number], number | boolean>>>;

interface ProjectClip extends Geometry {
	readonly id: string;
	readonly kind?: string;
	readonly sourceId: string;
	readonly gain?: number;
	readonly opaqueExtensions?: Readonly<Record<string, unknown>>;
}

interface ProjectSource {
	readonly id: string;
	readonly kind?: string;
	readonly storageKey?: string;
	readonly frameCount?: number;
	readonly sampleRate?: number;
	readonly channelCount?: number;
}

interface ProjectTrack {
	readonly id: string;
	readonly kind?: string;
	readonly type?: string;
}

interface Clock {
	readonly offsetSeconds: number;
	readonly trimLeftSeconds: number;
	readonly trimRightSeconds: number;
	readonly stretchRatio: number;
}

interface Binding extends Clock {
	readonly clipId: string;
	readonly trackId: string;
	readonly sourceId: string;
	readonly storageKey: string;
	readonly frameCount: number;
	readonly sampleRate: number;
	readonly channelCount: number;
	readonly clipGain: number;
	readonly geometry: Geometry;
	readonly slots: readonly (number | null)[];
}

interface RetainedClip {
	readonly clip: ProjectClip;
	readonly binding: Binding;
}

interface BoundProject {
	readonly tracks?: unknown;
	readonly projectBin?: Readonly<{ clips?: readonly ProjectClip[] }>;
	readonly clips: readonly ProjectClip[];
	readonly sources: readonly ProjectSource[];
}

export interface Aup4PreOriginDocumentState {
	readonly timing: ReadonlyMap<string, Clock & Pick<Binding, 'slots'>>;
	readonly trackGains: ReadonlyMap<string, number>;
}

/** Bind the original Bin item and immutable audio to the track that carried it. */
export function bindAup4PreOriginClip(
	clip: ProjectClip, source: ProjectSource, trackId: string,
	timing: Aup4ClipTiming, slots: readonly (number | null)[],
) {
	return {
		...clip, opaqueExtensions: { ...clip.opaqueExtensions, aup4PreOrigin: {
			clipId: clip.id, trackId, sourceId: source.id, storageKey: source.storageKey,
			frameCount: source.frameCount, sampleRate: source.sampleRate, channelCount: source.channelCount,
			geometry: Object.fromEntries(geometryFields.map(field => [field, clip[field]])),
			clipGain: clip.gain ?? 1, slots,
			offsetSeconds: timing.offsetSeconds, trimLeftSeconds: timing.trimLeftSeconds,
			trimRightSeconds: timing.trimRightSeconds, stretchRatio: timing.stretchRatio,
		} },
	};
}

/** Copies of a Bin clip can carry its opaque XML but cannot inherit its placement. */
export function retainedAup4PreOriginClips(project: Omit<BoundProject, 'projectBin'> & Readonly<{
	projectBin?: unknown;
}>): ReadonlyMap<string, RetainedClip> {
	const bin = project.projectBin as BoundProject['projectBin'];
	const result = new Map<string, RetainedClip>();
	if (!Array.isArray(bin?.clips) || !bin.clips.length || !Array.isArray(project.tracks)) return result;
	const tracks = new Set((project.tracks as readonly ProjectTrack[])
		.filter(track => isAudioMediaKind(track.type ?? track.kind)).map(track => track.id));
	const sources = new Map(project.sources.map(source => [source.id, source]));
	const timelineIds = new Set(project.clips.map(clip => clip.id));
	for (const clip of bin.clips as readonly ProjectClip[]) {
		const binding = clip.opaqueExtensions?.aup4PreOrigin as Partial<Binding> | undefined;
		const source = sources.get(clip.sourceId);
		if (!binding || !source || !isAudioMediaKind(clip.kind) || !isAudioMediaKind(source.kind)
			|| timelineIds.has(clip.id) || binding.clipId !== clip.id || binding.sourceId !== source.id
			|| typeof binding.trackId !== 'string' || !tracks.has(binding.trackId)
			|| !isRetainedClock(binding, source)
			|| !binding.geometry || !geometryFields.every(field => binding.geometry?.[field] === clip[field])) continue;
		result.set(clip.id, { clip, binding });
	}
	return result;
}

function isRetainedClock(binding: Partial<Binding>, source: ProjectSource): binding is Binding {
	const { frameCount, sampleRate, offsetSeconds, trimLeftSeconds, trimRightSeconds, stretchRatio, clipGain } = binding;
	if (!source.storageKey || binding.storageKey !== source.storageKey || frameCount !== source.frameCount
		|| sampleRate !== source.sampleRate || binding.channelCount !== source.channelCount
		|| typeof frameCount !== 'number' || typeof sampleRate !== 'number' || sampleRate <= 0 || frameCount <= 0
		|| !finiteNumber(offsetSeconds) || !finiteNumber(trimLeftSeconds) || !finiteNumber(trimRightSeconds)
		|| !finiteNumber(stretchRatio) || stretchRatio <= 0 || !finiteNumber(clipGain) || clipGain <= 0
		|| trimLeftSeconds < 0 || trimRightSeconds < 0 || !Array.isArray(binding.slots)
		|| binding.slots.some(slot => slot !== null && (!Number.isSafeInteger(slot) || slot < 0))) return false;
	const start = offsetSeconds + trimLeftSeconds;
	const end = offsetSeconds + frameCount / sampleRate * stretchRatio - trimRightSeconds;
	return start < end && end <= 0;
}

function finiteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

/** Rebind only placements that still owned their archived PCM before Scape assigned fresh keys. */
export function rebindScapeAup4PreOriginClips(
	project: Record<string, unknown>, archiveProject: Readonly<Record<string, unknown>>,
	sourceIdMap: ReadonlyMap<string, string>,
): void {
	const { projectBin, sources } = project as unknown as BoundProject;
	if (!projectBin?.clips?.some(clip => Object.hasOwn(clip.opaqueExtensions ?? {}, 'aup4PreOrigin'))) return;
	const original = retainedAup4PreOriginClips(archiveProject as unknown as BoundProject);
	const sourceById = new Map(sources.map(source => [source.id, source]));
	project.projectBin = { ...projectBin, clips: projectBin.clips.map(clip => {
		const previous = original.get(clip.id)?.binding;
		if (!previous) return withoutAup4PreOriginBinding(clip);
		const current = sourceById.get(clip.sourceId);
		if (!current?.storageKey || sourceIdMap.get(previous.sourceId) !== current.id) return withoutAup4PreOriginBinding(clip);
		if (previous.sourceId === current.id && previous.storageKey === current.storageKey) return clip;
		return { ...clip, opaqueExtensions: { ...clip.opaqueExtensions,
			aup4PreOrigin: { ...previous, sourceId: current.id, storageKey: current.storageKey },
		} };
	}) };
}

/** Keep the signed time and total playback span if normal export resamples this source. */
export function aup4PreOriginOutputTiming(binding: Binding, frameCount: number, sampleRate: number) {
	const { offsetSeconds, trimLeftSeconds, trimRightSeconds, stretchRatio, slots } = binding;
	const timing = { offsetSeconds, trimLeftSeconds, trimRightSeconds, stretchRatio, slots };
	if (frameCount === binding.frameCount && sampleRate === binding.sampleRate) return timing;
	const targetSpan = frameCount / sampleRate;
	const nativeSpan = binding.frameCount / binding.sampleRate * stretchRatio;
	const adjustedRatio = nativeSpan / targetSpan;
	return { ...timing, stretchRatio: adjustedRatio,
		trimRightSeconds: Math.max(trimRightSeconds, offsetSeconds + targetSpan * adjustedRatio) };
}

/** Keep known offline Bin audio optional while staging a native export. */
export function omitOfflineAup4PreOriginBindings<T extends Readonly<{ clips: readonly ProjectClip[]; projectBin?: unknown }>>(
	project: T, offlineClipIds: ReadonlySet<string>,
): T {
	if (!offlineClipIds.size) return project;
	const bin = project.projectBin as Readonly<{ clips: readonly ProjectClip[] }>;
	return { ...project, projectBin: { ...bin, clips: bin.clips.map(clip => (
		offlineClipIds.has(clip.id) ? withoutAup4PreOriginBinding(clip) : clip
	)) } };
}

function withoutAup4PreOriginBinding(clip: ProjectClip): ProjectClip {
	if (!clip.opaqueExtensions || !Object.hasOwn(clip.opaqueExtensions, 'aup4PreOrigin')) return clip;
	const opaqueExtensions = { ...clip.opaqueExtensions };
	delete opaqueExtensions.aup4PreOrigin;
	return { ...clip, opaqueExtensions };
}
