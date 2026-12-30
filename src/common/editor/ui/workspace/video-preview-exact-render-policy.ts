/* SPDX-License-Identifier: AGPL-3.0-only */

import { hasPendingVideoPreviewMediaSeek } from '../../controller/clip-video/video-preview-media-seek.ts';

/**
 * Ordinary playing frames retain the shader path. Resource-dependent current
 * sessions explicitly own continuous exact execution; a resource is never
 * omitted to keep playback on a shader-only route.
 */
export function shouldRenderExactProductVideoPreview(
	session: { readonly renderExact?: unknown; readonly exactPlaying?: true; readonly requiresAsyncFrames?: boolean } | null | undefined,
	transportState: unknown,
	frame?: Readonly<{ requiresLayeredPreview?: boolean }> | null,
) {
	return (transportState !== 'playing' || session?.exactPlaying === true || session?.requiresAsyncFrames === true) && frame?.requiresLayeredPreview !== true && typeof session?.renderExact === 'function';
}

/** Read back decoded media after its seek drains; readiness alone can still name the old picture. */
export function areVideoPreviewMediaLayersReadyForExactRender(
	layers: readonly {
		readonly entries: readonly { readonly video?: {
			readonly readyState?: number;
			readonly seeking?: boolean;
		} | null }[];
	}[],
) {
	return layers.every((layer) => layer.entries.every(({ video }) => (
		video != null && Number(video.readyState) >= 2 && video.seeking !== true
			&& !hasPendingVideoPreviewMediaSeek(video)
	)));
}
