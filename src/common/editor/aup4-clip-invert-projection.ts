/* SPDX-License-Identifier: AGPL-3.0-only */

import { readClipLoop } from './audio-clip-loop.ts';
import { canEncodeAup4NativeRealtimeEffect } from './aup4-effect-profiles.js';
import { isAup4AudioTrack } from './aup4-omitted-features.js';
import type { AutomationLaneV21 } from './automation-lane-v21.ts';
import { DEFAULT_CLIP_MICROFADE_SECONDS } from './clip-microfade.ts';
import { readMidiClip } from './midi-model.ts';
import { hasProductionMixerProjectAuthority } from './project-schema-version.ts';
import { clampUpperFirst } from '../foundation/number-clamp.ts';

interface ClipEffect {
	readonly id: string;
	readonly type: string;
	readonly enabled?: boolean;
	readonly bypassed?: boolean;
	readonly opaqueAudacityNode?: unknown;
}

interface ExportClip {
	readonly id: string;
	readonly sourceId: string;
	readonly kind: string;
	readonly effects?: readonly ClipEffect[];
	readonly effectsActive?: boolean;
	readonly opaqueExtensions?: Readonly<Record<string, unknown>>;
	readonly pitchCents?: number;
	readonly speedRatio?: number;
	readonly stretchToTempo?: boolean;
	readonly linkPitchAndTempo?: boolean;
	readonly warpMap?: unknown;
	readonly gain?: number;
	readonly fadeInFrames?: number;
	readonly fadeOutFrames?: number;
	readonly fadeInShape?: unknown;
	readonly fadeOutShape?: unknown;
	readonly trimStartFrames?: number;
	readonly trimEndFrames?: number;
	readonly reversed?: boolean;
	readonly envelope?: readonly unknown[];
	readonly durationFrames?: number;
	readonly sourceStartFrame?: number;
	readonly sourceDurationFrames?: number;
}

export interface AudacityClipInvertFadeRequest {
	readonly clipId: string;
	readonly sourceId: string;
	readonly sourceStartFrame: number;
	readonly durationFrames: number;
	readonly sampleRate: number;
	readonly channelCount: number;
	readonly fadeInFrames: number;
	readonly fadeOutFrames: number;
}

export interface AudacityClipInvertFadePcm {
	readonly clipId: string;
	readonly incoming: readonly Float32Array[];
	readonly outgoing: readonly Float32Array[];
}

export type AudacityClipInvertFadeRenderer = (
	request: AudacityClipInvertFadeRequest, source: Readonly<{
		sourceId: string; sampleRate: number; channels: readonly Float32Array[];
	}>, signal?: AbortSignal,
) => Promise<AudacityClipInvertFadePcm | undefined>;

/** Use renderer-staged PCM only for the default, non-overlapping edge pair. */
export function audacityClipRackDefaultFades(clip: ExportClip, source: Readonly<{
	id: string; sampleRate: number; channelCount: number;
}>): AudacityClipInvertFadeRequest | undefined {
	const { durationFrames, sourceStartFrame, fadeInFrames, fadeOutFrames } = clip;
	if (durationFrames === undefined || sourceStartFrame === undefined || clip.sourceId !== source.id
		|| clip.reversed || clip.trimStartFrames || clip.trimEndFrames || clip.fadeInShape !== 1 || clip.fadeOutShape !== 1) return;
	const frames = clampUpperFirst(Math.round(source.sampleRate * DEFAULT_CLIP_MICROFADE_SECONDS), 1, Math.floor(durationFrames / 2));
	if (!frames || fadeInFrames !== frames || fadeOutFrames !== frames) return;
	return { clipId: clip.id, sourceId: source.id, sourceStartFrame, durationFrames, sampleRate: source.sampleRate,
		channelCount: source.channelCount, fadeInFrames, fadeOutFrames };
}

/** Identify owners when every lane targets a known audio track's post-rack fader. */
export function audacityClipRackGainLaneTrackIds(project: Readonly<{
	tracks: readonly Readonly<{ id: string }>[];
	automationLanes?: readonly Pick<AutomationLaneV21, 'address'>[];
}>): ReadonlySet<string> | undefined {
	const owners = new Set<string>();
	const lanes = project.automationLanes;
	if (!lanes?.length) return owners;
	if (!hasProductionMixerProjectAuthority(project)) return;
	const audioTrackIds = new Set(project.tracks.filter(isAup4AudioTrack).map(track => track.id));
	for (const lane of lanes) {
		const address = lane?.address;
		if (address?.kind !== 'strip' || address.parameterId !== 'gain' || address.strip?.kind !== 'track'
			|| !audioTrackIds.has(address.strip.id)) return;
		owners.add(address.strip.id);
	}
	return owners;
}

/** Project an active Invert chain at the original clock without moving it through another clip processor. */
export function audacityClipRackInverts(
	clip: ExportClip, source: Readonly<{ sampleRate: number; channelCount: number }>, projectRate: number,
	fadeRequest?: AudacityClipInvertFadeRequest,
): readonly ClipEffect[] | undefined {
	if (clip.kind !== 'audio' || clip.effectsActive === false || !clip.effects?.length
		|| source.sampleRate !== projectRate || source.channelCount > 2
		|| clip.durationFrames !== clip.sourceDurationFrames
		|| clip.warpMap != null || readMidiClip(clip) || readClipLoop(clip)
		|| clip.pitchCents || clip.stretchToTempo || clip.linkPitchAndTempo || (clip.speedRatio ?? 1) !== 1
		|| (clip.gain ?? 1) !== 1 || clip.envelope?.length || (!fadeRequest && (clip.fadeInFrames || clip.fadeOutFrames))) return;
	const opaque = clip.opaqueExtensions;
	if (opaque?.effects != null || opaque?.aup4WaveClip != null || opaque?.aup4WaveClips != null
		|| clip.effects.some(effect => effect.type === 'missing' || effect.opaqueAudacityNode != null)) return;
	const active = clip.effects.filter(effect => effect.enabled !== false && effect.bypassed !== true);
	if (active.length && active.every(effect => effect.type === 'audacity-invert' && canEncodeAup4NativeRealtimeEffect(effect))) return active;
}
