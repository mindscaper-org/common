/* SPDX-License-Identifier: AGPL-3.0-only */

import { isIdentityInterchangeChannelSelection, isUnboundInterchangeAudioSource, type UnboundInterchangeAudioSource } from './audio-media-kind.ts';
import { collectAlternativeSourceIds } from './alternative-source-references.ts';
import { readMidiClip, readMidiTrack } from './midi-model.ts';
import { resolveRuntimeClipProjection, type RuntimeClipProject, type RuntimePersistedClip } from './runtime-clip-projection.ts';
import { collectTakeGroupSourceIds } from './take-group-source-references.ts';
import type { AudioEditorCommandPayloads } from './commands/protocol.ts';

export interface InterchangeAudioBindingClip extends RuntimePersistedClip {
	readonly id: string;
	readonly sourceId: string;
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

export function unboundTimelineAudioSource(project: InterchangeAudioBindingProject, clipId: string): UnboundInterchangeAudioSource | null {
	const clip = project.clips.find(candidate => candidate.id === clipId);
	if (clip?.kind !== 'audio' || readMidiClip(clip)
		|| project.tracks?.some(track => track.clipIds?.includes(clip.id) && readMidiTrack(track))) return null;
	const source = project.sources.find(candidate => candidate.id === clip.sourceId);
	if (!isUnboundInterchangeAudioSource(source)) return null;
	const marker = source.opaqueExtensions['soundscaper.interchange'];
	const indices = 'channelIndices' in marker ? marker.channelIndices : undefined;
	if (marker.format === 'sesx') {
		// Older archives gave malformed and omitted maps the same marker.
		const status = 'channelMapStatus' in marker ? marker.channelMapStatus : undefined;
		if (status === 'invalid' || (indices === undefined && status !== 'implicit')) return null;
	}
	if (marker.format === 'edl' && indices !== undefined) return cmxInterchangeChannelSelection(source) ? source : null;
	return isIdentityInterchangeChannelSelection(indices) ? source : null;
}

/** CMX creates a separate reference ID for each authored physical channel view. */
export function cmxInterchangeChannelSelection(source: UnboundInterchangeAudioSource): readonly number[] | null {
	const marker = source.opaqueExtensions['soundscaper.interchange'];
	if (marker.format !== 'edl' || !('channelIndices' in marker) || !Array.isArray(marker.channelIndices)
		|| !('path' in marker) || typeof marker.path !== 'string' || !marker.path || !('mediaId' in marker)) return null;
	const indices: readonly unknown[] = [...marker.channelIndices];
	if (indices.length !== source.channelCount
		|| !indices.every((index): index is number => typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < 4)
		|| (indices.length !== 1 && (indices.length !== 2 || indices[0] !== 0 || indices[1] !== 1))) return null;
	return marker.mediaId === `audio-channel-${indices.map(index => index + 1).join(',')}:${marker.path}` ? Object.freeze([...indices]) : null;
}

export function admitsInterchangeAudioBinding(project: InterchangeAudioBindingProject, previous: UnboundInterchangeAudioSource, candidate: BindingSource): boolean {
	if (candidate.kind !== 'audio' || candidate.id === previous.id || isUnboundInterchangeAudioSource(candidate)
		|| candidate.sampleRate !== previous.sampleRate || candidate.channelCount !== previous.channelCount
		|| typeof candidate.frameCount !== 'number' || !Number.isSafeInteger(candidate.frameCount)) return false;
	const references = [...project.clips, ...(project.projectBin?.clips ?? [])].filter(clip => clip.sourceId === previous.id);
	const frameCount = candidate.frameCount;
	return references.every(clip => {
		const resolved = resolveRuntimeClipProjection(project, clip);
		return resolved.sourceStartFrame + resolved.sourceDurationFrames + (clip.trimEndFrames ?? 0) <= frameCount;
	});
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
	if (!source || !admitsInterchangeAudioBinding(project, original, source)) {
		throw new RangeError('The selected audio does not cover the original source ranges and layout.');
	}
	const reconnect = (clip: InterchangeAudioBindingClip) => clip.sourceId === original.id ? { ...clip, sourceId: source.id,
		renderCacheRevision: (clip.renderCacheRevision ?? 0) + 1 } : clip;
	project.clips = project.clips.map(reconnect);
	projectBin.clips = projectBin.clips.map(reconnect);
	const retainedSources = collectAlternativeSourceIds(project, collectTakeGroupSourceIds(project));
	if (!retainedSources.has(original.id)) removeSource(project, original.id);
}
