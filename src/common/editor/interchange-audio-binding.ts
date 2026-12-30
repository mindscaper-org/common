/* SPDX-License-Identifier: AGPL-3.0-only */

import { isIdentityInterchangeChannelSelection, isUnboundInterchangeAudioSource, type UnboundInterchangeAudioSource } from './audio-media-kind.ts';
import { collectAlternativeSourceIds } from './alternative-source-references.ts';
import { readClipLoop } from './audio-clip-loop.ts';
import { CLIP_SOURCE_STRETCH_EXTENSION } from './clip-source-stretch-memory.ts';
import { readMidiClip, readMidiTrack } from './midi-model.ts';
import { admitsOtioWidthRelink } from './otio-original-width-relink.ts';
import { resolveRuntimeClipProjection, type RuntimeClipProject, type RuntimePersistedClip } from './runtime-clip-projection.ts';
import { collectTakeGroupSourceIds } from './take-group-source-references.ts';
import type { AudioEditorCommandPayloads } from './commands/protocol.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

export interface InterchangeAudioBindingClip extends RuntimePersistedClip {
	readonly id: string;
	readonly sourceId: string;
	readonly trimStartFrames?: number;
	readonly trimEndFrames?: number;
	readonly renderCacheRevision?: number;
}

interface BindingSource {
	readonly id: string;
	readonly kind?: unknown;
	readonly sampleRate?: number;
	readonly channelCount?: number;
	readonly frameCount?: number;
}

export interface InterchangeAudioBindingProject extends RuntimeClipProject {
	readonly sources: readonly BindingSource[];
	readonly clips: readonly InterchangeAudioBindingClip[];
	readonly tracks?: readonly Readonly<{ readonly id: string; readonly clipIds?: readonly string[] }>[];
	readonly projectBin?: Readonly<{ readonly clips: readonly InterchangeAudioBindingClip[] }>;
}

interface ReconnectionProject extends InterchangeAudioBindingProject {
	clips: readonly InterchangeAudioBindingClip[];
}

const FCPXML_CHANNEL_VIEW_PREFIX = 'audio-channels:';

export function unboundTimelineAudioSource(project: InterchangeAudioBindingProject, clipId: string): UnboundInterchangeAudioSource | null {
	const clip = project.clips.find(candidate => candidate.id === clipId);
	if (clip?.kind !== 'audio' || readMidiClip(clip)
		|| project.tracks?.some(track => track.clipIds?.includes(clip.id) && readMidiTrack(track))) return null;
	const source = project.sources.find(candidate => candidate.id === clip.sourceId);
	return isUnboundInterchangeAudioSource(source) && canRelinkInterchangeOriginal(source) ? source : null;
}

/** Use the same offline source admission for Clip Relink and import recovery guidance. */
export function canRelinkInterchangeOriginal(source: UnboundInterchangeAudioSource): boolean {
	const marker = source.opaqueExtensions['soundscaper.interchange'];
	const indices = 'channelIndices' in marker ? marker.channelIndices : undefined;
	if (marker.format === 'sesx') {
		// Older archives gave malformed and omitted maps the same marker.
		const status = 'channelMapStatus' in marker ? marker.channelMapStatus : undefined;
		if (status === 'invalid' || (indices === undefined && status !== 'implicit')) return false;
	}
	const expectsFcpxmlChannelView = marker.format === 'fcpxml' && 'mediaId' in marker && typeof marker.mediaId === 'string'
		&& marker.mediaId.startsWith(FCPXML_CHANNEL_VIEW_PREFIX);
	if ((marker.format === 'edl' || marker.format === 'fcpxml') && (indices !== undefined || expectsFcpxmlChannelView)) {
		return interchangeOriginalChannelSelection(source) !== null;
	}
	return isIdentityInterchangeChannelSelection(indices);
}

/** Use the ordered physical channel view only when its format's reference identity certifies it. */
export function interchangeOriginalChannelSelection(source: UnboundInterchangeAudioSource): readonly number[] | null {
	const marker = source.opaqueExtensions['soundscaper.interchange'];
	if ((marker.format !== 'edl' && marker.format !== 'fcpxml') || !('channelIndices' in marker) || !Array.isArray(marker.channelIndices)
		|| !('path' in marker) || typeof marker.path !== 'string' || !marker.path || !('mediaId' in marker) || typeof marker.mediaId !== 'string') return null;
	const maximum = marker.format === 'edl' ? 4 : 64;
	if (marker.channelIndices.length !== source.channelCount || marker.channelIndices.length > maximum) return null;
	const indices: readonly unknown[] = [...marker.channelIndices];
	if (!indices.every((index): index is number => typeof index === 'number' && isSafeIntegerInRange(index, 0) && index < maximum)) return null;
	if (marker.format === 'edl') {
		if (indices.length !== 1 && (indices.length !== 2 || indices[0] !== 0 || indices[1] !== 1)) return null;
		return marker.mediaId === `audio-channel-${indices.map(index => index + 1).join()}:${marker.path}` ? Object.freeze(indices) : null;
	}
	const suffix = `:${indices.join()}`;
	return marker.mediaId.length > FCPXML_CHANNEL_VIEW_PREFIX.length + suffix.length
		&& marker.mediaId.startsWith(FCPXML_CHANNEL_VIEW_PREFIX) && marker.mediaId.endsWith(suffix) ? Object.freeze(indices) : null;
}

export function admitsInterchangeAudioBinding(project: InterchangeAudioBindingProject, previous: UnboundInterchangeAudioSource, candidate: BindingSource): boolean {
	return interchangeAudioBindingWindows(project, previous, candidate) !== null;
}

interface NativeSourceWindow {
	readonly sourceStartFrame: number;
	readonly sourceDurationFrames: number;
	readonly trimStartFrames: number;
	readonly trimEndFrames: number;
}

function exactSourceFrames(frame: number, oldRate: number, newRate: number): number | null {
	const scaled = BigInt(frame) * BigInt(newRate);
	const previous = BigInt(oldRate);
	const result = Number(scaled / previous);
	return scaled % previous === 0n && Number.isSafeInteger(result) ? result : null;
}

function interchangeAudioBindingWindows(project: InterchangeAudioBindingProject, previous: UnboundInterchangeAudioSource, candidate: BindingSource) {
	const { sampleRate, frameCount } = candidate;
	if (candidate.kind !== 'audio' || candidate.id === previous.id || isUnboundInterchangeAudioSource(candidate)
		|| typeof sampleRate !== 'number' || !isSafeIntegerInRange(sampleRate, 1)
		|| typeof frameCount !== 'number' || !Number.isSafeInteger(frameCount)) return null;
	if (candidate.channelCount !== previous.channelCount && !admitsOtioWidthRelink(project, previous, candidate.channelCount)) return null;
	const changeClock = sampleRate !== previous.sampleRate;
	const marker = previous.opaqueExtensions['soundscaper.interchange'];
	if (changeClock && (marker.format !== 'otio' || !('sourceClockIsPlaceholder' in marker) || marker.sourceClockIsPlaceholder !== true)) return null;
	const windows = new Map<string, NativeSourceWindow>();
	for (const clip of [...project.clips, ...(project.projectBin?.clips ?? [])]) {
		if (clip.sourceId !== previous.id) continue;
		const resolved = resolveRuntimeClipProjection(project, clip);
		if (!changeClock) {
			if (resolved.sourceEndFrame + (clip.trimEndFrames ?? 0) > frameCount) return null;
			continue;
		}
		const extensions = clip.opaqueExtensions;
		if (clip.kind !== 'audio' || clip.warpMap != null || readClipLoop(clip)
			|| (extensions && typeof extensions === 'object' && CLIP_SOURCE_STRETCH_EXTENSION in extensions)) return null;
		const sourceStartFrame = exactSourceFrames(resolved.sourceStartFrame, previous.sampleRate, sampleRate);
		const sourceDurationFrames = exactSourceFrames(resolved.sourceDurationFrames, previous.sampleRate, sampleRate);
		const trimStartFrames = exactSourceFrames(clip.trimStartFrames ?? 0, previous.sampleRate, sampleRate);
		const trimEndFrames = exactSourceFrames(clip.trimEndFrames ?? 0, previous.sampleRate, sampleRate);
		if (sourceStartFrame === null || sourceDurationFrames === null || trimStartFrames === null || trimEndFrames === null
			|| sourceStartFrame + sourceDurationFrames + trimEndFrames > frameCount) return null;
		windows.set(clip.id, { sourceStartFrame, sourceDurationFrames, trimStartFrames, trimEndFrames });
	}
	return windows;
}

/** Rebind the validated draft, then let its command owner retire the unreferenced source. */
export function replaceUnboundInterchangeAudio(project: ReconnectionProject, projectBin: { clips: readonly InterchangeAudioBindingClip[] },
	command: AudioEditorCommandPayloads['project-bin/replace-media'], removeSource: (draft: ReconnectionProject, sourceId: string) => void): void {
	const original = unboundTimelineAudioSource(project, command.clipId);
	const binding = command.replacements?.length === 1 ? command.replacements[0] : null;
	if (!original || binding?.oldSourceId !== original.id || command.shortfallMode !== 'keep-spacing') {
		throw new RangeError('The offline audio reference changed before it could be reconnected.');
	}
	const source = project.sources.find(candidate => candidate.id === binding.newSourceId);
	const windows = source && interchangeAudioBindingWindows(project, original, source);
	if (!source || !windows) {
		throw new RangeError('The selected audio does not cover the original source ranges and layout.');
	}
	const reconnect = (clip: InterchangeAudioBindingClip) => clip.sourceId === original.id ? { ...clip, ...windows.get(clip.id), sourceId: source.id,
		renderCacheRevision: (clip.renderCacheRevision ?? 0) + 1 } : clip;
	project.clips = project.clips.map(reconnect);
	projectBin.clips = projectBin.clips.map(reconnect);
	const retainedSources = collectAlternativeSourceIds(project, collectTakeGroupSourceIds(project));
	if (!retainedSources.has(original.id)) removeSource(project, original.id);
}
