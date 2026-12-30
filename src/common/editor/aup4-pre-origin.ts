/* SPDX-License-Identifier: AGPL-3.0-only */

import { isAudioMediaKind } from './audio-media-kind.ts';
import type { Aup4ClipTiming } from './aup4-clip-timing.ts';
import { assignAup4OverlapLanes } from './aup4-export-overlap-lanes.ts';
import { isFiniteNumber } from '../foundation/scalar-admission.ts';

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
	readonly clipIds?: readonly string[];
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
	readonly projectSampleRate?: number;
}

type PlacementKey = 'aup4PreOrigin' | 'aup4PositiveSubFrame';

interface RetainedClip {
	readonly clip: ProjectClip;
	readonly binding: Binding;
	readonly placementKey: PlacementKey;
}

interface BoundProject {
	readonly sampleRate?: unknown;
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
export function bindAup4BinClip(
	clip: ProjectClip, source: ProjectSource, trackId: string,
	timing: Aup4ClipTiming, slots: readonly (number | null)[], projectSampleRate: number,
) {
	const placementKey = timing.positiveSubFrame ? 'aup4PositiveSubFrame' : 'aup4PreOrigin';
	return {
		...clip, opaqueExtensions: { ...clip.opaqueExtensions, [placementKey]: {
			clipId: clip.id, trackId, sourceId: source.id, storageKey: source.storageKey,
			frameCount: source.frameCount, sampleRate: source.sampleRate, channelCount: source.channelCount,
			geometry: Object.fromEntries(geometryFields.map(field => [field, clip[field]])),
			clipGain: clip.gain ?? 1, slots,
			offsetSeconds: timing.offsetSeconds, trimLeftSeconds: timing.trimLeftSeconds,
			trimRightSeconds: timing.trimRightSeconds, stretchRatio: timing.stretchRatio,
			...(!!timing.positiveSubFrame && { projectSampleRate }),
		} },
	};
}

type ExportProject = Omit<BoundProject, 'projectBin'> & Readonly<{
	projectBin?: unknown;
}>;

/** Copies of a Bin clip can carry its opaque XML but cannot inherit its placement. */
function ownedBinClips(project: ExportProject): Map<string, RetainedClip> {
	const bin = project.projectBin as BoundProject['projectBin'];
	const result = new Map<string, RetainedClip>();
	if (!Array.isArray(bin?.clips) || !bin.clips.length || !Array.isArray(project.tracks)) return result;
	const tracks = new Set((project.tracks as readonly ProjectTrack[])
		.filter(track => isAudioMediaKind(track.type ?? track.kind)).map(track => track.id));
	const sources = new Map(project.sources.map(source => [source.id, source]));
	const timelineIds = new Set(project.clips.map(clip => clip.id));
	for (const clip of bin.clips as readonly ProjectClip[]) {
		const key = placementKey(clip);
		const binding = key ? clip.opaqueExtensions?.[key] as Partial<Binding> | undefined : undefined;
		const source = sources.get(clip.sourceId);
		if (!key || !binding || !source || !isAudioMediaKind(clip.kind) || !isAudioMediaKind(source.kind)
			|| timelineIds.has(clip.id) || binding.clipId !== clip.id || binding.sourceId !== source.id
			|| typeof binding.trackId !== 'string' || !tracks.has(binding.trackId)
			|| !isRetainedClock(binding, source, key)
			|| !binding.geometry || !geometryFields.every(field => binding.geometry?.[field] === clip[field])) continue;
		result.set(clip.id, { clip, binding, placementKey: key });
	}
	return result;
}

/** Restore positive detached audio only at the original clock and in unused time on its native lane. */
export function retainedAup4BinClips(project: ExportProject): ReadonlyMap<string, RetainedClip> {
	const retained = ownedBinClips(project);
	const positive = [...retained.values()].filter(item => item.placementKey === 'aup4PositiveSubFrame');
	if (!positive.length) return retained;
	const clips = new Map(project.clips.map(clip => [clip.id, clip]));
	const sources = new Map(project.sources.map(source => [source.id, source]));
	const positiveTracks = new Map(positive.map(({ binding }) => [binding.trackId, binding]));
	const changedProfiles = new Set<string>();
	const primaryLaneByTrack = new Map<string, readonly FrameRange[]>();
	for (const { binding } of retained.values()) {
		const expected = positiveTracks.get(binding.trackId);
		if (expected && !matchesSourceProfile(sources.get(binding.sourceId), expected)) changedProfiles.add(binding.trackId);
	}
	for (const track of project.tracks as readonly ProjectTrack[]) {
		const expected = positiveTracks.get(track.id);
		if (!expected || changedProfiles.has(track.id)) continue;
		const active = (track.clipIds ?? []).map(id => clips.get(id));
		if (active.some(clip => !matchesSourceProfile(sources.get(clip?.sourceId ?? ''), expected))) {
			changedProfiles.add(track.id);
			continue;
		}
		const primaryLane = primaryLaneRanges(active);
		if (primaryLane) primaryLaneByTrack.set(track.id, primaryLane);
	}
	for (const { clip, binding } of positive) {
		const primaryLane = primaryLaneByTrack.get(binding.trackId);
		if (project.sampleRate !== binding.projectSampleRate || !primaryLane || overlapsPrimaryLane(binding, primaryLane)) {
			retained.delete(clip.id);
		}
	}
	return retained;
}

interface FrameRange {
	readonly start: number;
	readonly end: number;
}

function primaryLaneRanges(clips: readonly (ProjectClip | undefined)[]): readonly FrameRange[] | null {
	const byId = new Map<string, FrameRange>();
	const intervals = [];
	for (const clip of clips) {
		const start = clip?.timelineStartFrame, duration = clip?.durationFrames;
		if (!clip || typeof start !== 'number' || typeof duration !== 'number'
			|| start < 0 || duration <= 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(duration)
			|| !Number.isSafeInteger(start + duration)) return null;
		intervals.push({ id: clip.id, timelineStartFrame: start, durationFrames: duration });
		byId.set(clip.id, { start, end: start + duration });
	}
	const [primary] = assignAup4OverlapLanes(intervals);
	return (primary ?? []).map(id => byId.get(id)!);
}

function overlapsPrimaryLane(binding: Binding, lane: readonly FrameRange[]): boolean {
	const { projectSampleRate, sampleRate, frameCount, stretchRatio, offsetSeconds, trimLeftSeconds, trimRightSeconds } = binding;
	if (projectSampleRate === undefined) return true;
	const start = offsetSeconds + trimLeftSeconds;
	const end = offsetSeconds + frameCount / sampleRate * stretchRatio - trimRightSeconds;
	let lower = 0, upper = lane.length;
	while (lower < upper) {
		const middle = lower + Math.floor((upper - lower) / 2);
		if (lane[middle]!.end / projectSampleRate <= start) lower = middle + 1;
		else upper = middle;
	}
	const firstAfterStart = lane[lower];
	return firstAfterStart !== undefined && firstAfterStart.start / projectSampleRate < end;
}

function matchesSourceProfile(source: ProjectSource | undefined, binding: Binding): boolean {
	return Boolean(source && source.sampleRate === binding.sampleRate && source.channelCount === binding.channelCount);
}

function isRetainedClock(binding: Partial<Binding>, source: ProjectSource, placement: PlacementKey): binding is Binding {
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
	if (!(start < end)) return false;
	if (placement === 'aup4PreOrigin') return end <= 0;
	const { projectSampleRate, channelCount, slots } = binding;
	const nativeSeconds = frameCount / sampleRate * stretchRatio - (trimLeftSeconds + trimRightSeconds);
	return start >= 0 && (channelCount === 1 || channelCount === 2) && slots.length === channelCount
		&& slots.every(slot => slot !== null)
		&& typeof projectSampleRate === 'number' && Number.isSafeInteger(projectSampleRate) && projectSampleRate > 0
		&& nativeSeconds > 0 && Math.round(nativeSeconds * projectSampleRate) === 0;
}

function finiteNumber(value: unknown): value is number {
	return isFiniteNumber(value);
}

/** Rebind only placements that still owned their archived PCM before Scape assigned fresh keys. */
export function rebindScapeAup4BinClips(
	project: Record<string, unknown>, archiveProject: Readonly<Record<string, unknown>>,
	sourceIdMap: ReadonlyMap<string, string>,
): void {
	const { projectBin, sources } = project as unknown as BoundProject;
	if (!projectBin?.clips?.some(clip => placementKey(clip))) return;
	const original = ownedBinClips(archiveProject as unknown as BoundProject);
	const sourceById = new Map(sources.map(source => [source.id, source]));
	project.projectBin = { ...projectBin, clips: projectBin.clips.map(clip => {
		const retained = original.get(clip.id);
		if (!retained) return withoutAup4BinBinding(clip);
		const { binding: previous, placementKey: key } = retained;
		const current = sourceById.get(clip.sourceId);
		if (!current?.storageKey || sourceIdMap.get(previous.sourceId) !== current.id) return withoutAup4BinBinding(clip);
		if (previous.sourceId === current.id && previous.storageKey === current.storageKey) return clip;
		return { ...clip, opaqueExtensions: { ...clip.opaqueExtensions,
			[key]: { ...previous, sourceId: current.id, storageKey: current.storageKey },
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

/** Keep the writer's optional placements aligned with the sources staged for this save. */
export function selectedAup4BinBindings<T extends Readonly<{ clips: readonly ProjectClip[]; projectBin?: unknown }>>(
	project: T, availableClipIds: ReadonlySet<string>,
): T {
	const bin = project.projectBin as BoundProject['projectBin'];
	if (!bin?.clips?.some(clip => placementKey(clip) && !availableClipIds.has(clip.id))) return project;
	return { ...project, projectBin: { ...bin, clips: bin.clips.map(clip => (
		availableClipIds.has(clip.id) ? clip : withoutAup4BinBinding(clip)
	)) } };
}

function placementKey(clip: ProjectClip): PlacementKey | null {
	if (!clip.opaqueExtensions) return null;
	if (Object.hasOwn(clip.opaqueExtensions, 'aup4PositiveSubFrame')) return 'aup4PositiveSubFrame';
	return Object.hasOwn(clip.opaqueExtensions, 'aup4PreOrigin') ? 'aup4PreOrigin' : null;
}

function withoutAup4BinBinding(clip: ProjectClip): ProjectClip {
	if (!placementKey(clip)) return clip;
	const opaqueExtensions = { ...clip.opaqueExtensions };
	delete opaqueExtensions.aup4PreOrigin;
	delete opaqueExtensions.aup4PositiveSubFrame;
	return { ...clip, opaqueExtensions };
}
