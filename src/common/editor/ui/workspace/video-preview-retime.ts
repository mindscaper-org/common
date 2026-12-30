/* SPDX-License-Identifier: AGPL-3.0-only */

import { seekVideoPreviewMedia, type VideoPreviewMediaSeekSource } from '../../controller/clip-video/video-preview-media-seek.ts';
import { indexedVideoSourceSeekSeconds } from '../../video-source-time.ts';

import {
	createRegisteredVideoRetimeWebCorePreviewResolver,
	type VideoRetimeWebCorePreviewResolver,
} from '../../video-retime-web-core-preview.ts';
import { clamp as clampNumber } from '../../../foundation/number-clamp.ts';
import { isNonArrayObject } from '../../../foundation/non-array-object.ts';

export interface VideoPreviewRetimeResolution {
	readonly resolver: VideoRetimeWebCorePreviewResolver | null;
	readonly failed: boolean;
}

/** Activate exact preview only on the selected controller and when a curve is present. */
export function resolveRegisteredVideoRetimePreview(
	project: unknown,
	selectedWebCore: boolean,
): Readonly<VideoPreviewRetimeResolution> {
	const clips = record(project)?.clips;
	const hasRetime = Array.isArray(clips)
		&& clips.some((clip) => record(clip)?.kind === 'video' && record(clip)?.retimeMap != null);
	if (!selectedWebCore || !hasRetime) return Object.freeze({ resolver: null, failed: false });
	try {
		return Object.freeze({
			resolver: createRegisteredVideoRetimeWebCorePreviewResolver(project),
			failed: false,
		});
	} catch {
		return Object.freeze({ resolver: null, failed: true });
	}
}

/** Keep exact retime preview frame-addressed while preserving legacy continuous playback. */
export function synchronizeVideoPreviewMedia(
	video: VideoPreviewMediaSeekSource & Pick<HTMLVideoElement, 'playbackRate' | 'pause' | 'play'>
		& Partial<Pick<HTMLVideoElement, 'paused' | 'ended'>>,
	entry: Readonly<{
		readonly source?: unknown;
		readonly clip?: unknown;
		readonly timelineSample?: number;
		readonly sourceTimeSeconds?: unknown;
		readonly playbackRate?: unknown;
		readonly exactPresentation?: unknown;
	}>,
	transportPlaybackRate: number,
	transportState: string,
): void {
	const sourceTime = Math.max(0, Number(entry.sourceTimeSeconds) || 0);
	const exact = entry.exactPresentation === true;
	const targetTime = !exact && transportState !== 'playing'
		? indexedVideoSourceSeekSeconds(entry.source, sourceTime, entry.clip, entry.timelineSample) : sourceTime;
	// Drift tolerance keeps continuous playback from seeking on every update.
	// A stopped transport owns an explicit picture, even a single frame away.
	const tolerance = exact || transportState !== 'playing' ? 0.000001 : 0.08;
	try {
		seekVideoPreviewMedia(video, targetTime, tolerance);
	} catch {
		// Metadata can still be loading; media readiness callbacks retry the seek.
	}
	if (!exact) video.playbackRate = clampNumber((Number(entry.playbackRate) || 1) * transportPlaybackRate, 0.0625, 16);
	if (!exact && transportState === 'playing') {
		if (video.paused !== false || video.ended === true) void video.play().catch(() => undefined);
	} else if (video.paused !== true) video.pause();
}

function record(value: unknown): Readonly<Record<string, unknown>> | null {
	return isNonArrayObject(value)
		? value as Readonly<Record<string, unknown>> : null;
}
