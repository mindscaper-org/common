/* SPDX-License-Identifier: AGPL-3.0-only */

import { WAV_PCM_MINIMUM_FORMAT_BYTES } from './wav-pcm-chunk-reader.ts';

/** WAVE descriptors may carry only the header, with no sample data. */
export function waveSummaryChannelCount(bytes: Uint8Array | undefined): number | undefined {
	if (!bytes || bytes.length < 12) return undefined;
	const decoder = new TextDecoder(), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	if (decoder.decode(bytes.subarray(0, 4)) !== 'RIFF' || decoder.decode(bytes.subarray(8, 12)) !== 'WAVE') return undefined;
	for (let offset = 12; offset + 8 <= bytes.length;) {
		const tag = decoder.decode(bytes.subarray(offset, offset + 4));
		const size = view.getUint32(offset + 4, true);
		if (offset + 8 + size > bytes.length) return undefined;
		if (tag === 'fmt ' && size >= WAV_PCM_MINIMUM_FORMAT_BYTES) return view.getUint16(offset + 10, true);
		offset += 8 + size + (size & 1);
	}
	return undefined;
}
