/* SPDX-License-Identifier: AGPL-3.0-only */

import { captionLoss, type VideoCaptionInterchangeLossV1 } from './video-caption-interchange-contract-v27.ts';
import type { VideoCaptionTrackV1 } from './video-caption-track-v27.ts';

const WEBVTT_RESERVED_CUE_ID = /^(?:NOTE|REGION|STYLE)$/u;
const FFMPEG_BLOCK_PREFIX = /^(?:NOTE|REGION|STYLE|WEBVTT)/u;

export function createWebVttCueIdentities(
	track: VideoCaptionTrackV1,
	losses: VideoCaptionInterchangeLossV1[],
	ffmpegWebVttIdentifiers: boolean,
): ReadonlyMap<string, string> {
	const reserved = ffmpegWebVttIdentifiers ? FFMPEG_BLOCK_PREFIX : WEBVTT_RESERVED_CUE_ID;
	const used = new Set(track.cues.filter(({ id }) => !reserved.test(id)).map(({ id }) => id));
	const identities = new Map<string, string>();
	let count = 0;
	for (const cue of track.cues) {
		if (!reserved.test(cue.id)) {
			identities.set(cue.id, cue.id);
			continue;
		}
		let identifier: string;
		do { identifier = `soundscaper-cue-${String(++count)}`; } while (used.has(identifier));
		used.add(identifier);
		identities.set(cue.id, identifier);
		const ffmpegOnly = !WEBVTT_RESERVED_CUE_ID.test(cue.id);
		losses.push(captionLoss('cue-identity-normalized', `cues.${cue.id}.id`, ffmpegOnly
			? 'The cue identifier was changed so FFmpeg reads this block as a subtitle.'
			: 'WebVTT reserves this cue identifier as a global block keyword.',
		{ source: cue.id, id: identifier, ...(ffmpegOnly ? { consumer: 'ffmpeg' } : {}) }));
	}
	return identities;
}
