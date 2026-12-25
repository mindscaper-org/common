/* SPDX-License-Identifier: AGPL-3.0-only */

import { safeScapeEntryId } from './scape-byte-stream.ts';
import type { UnboundInterchangeAudioSource } from './audio-media-kind.ts';

export const SCAPE_OFFLINE_AUDIO_ENCODING = 'offline-audio-reference-v1';

const MIME_TYPE = 'application/vnd.soundscaper.offline-audio-reference+json';
const MAXIMUM_DESCRIPTOR_BYTES = 4096;
const encoder = new TextEncoder();

export function scapeOfflineAudioAsset(source: UnboundInterchangeAudioSource) {
	const { id: sourceId, frameCount, sampleRate, channelCount } = source;
	const body = encoder.encode(JSON.stringify({ sourceId, frameCount, sampleRate, channelCount }));
	if (body.byteLength > MAXIMUM_DESCRIPTOR_BYTES) throw new RangeError('The Scape offline audio reference is too large.');
	return {
		entry: `references/${safeScapeEntryId(sourceId)}.offline.json`,
		encoding: SCAPE_OFFLINE_AUDIO_ENCODING,
		mimeType: MIME_TYPE,
		size: body.byteLength,
		body,
	};
}
