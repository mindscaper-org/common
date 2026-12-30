/* SPDX-License-Identifier: AGPL-3.0-only */

import { PcmStorageCorruptionError, WAVPACK_PCM_MAXIMUM_FRAMES } from '../wavpack/pcm.js';
import type { StorageRecord } from './media-records.ts';
import type { SourcePcmChunk } from './source-read-repository.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';

/** Admit the one PCM source-chunk frame bound shared by repository read/write paths. */
export function normalizePcmChunkFrames(value: unknown): number {
	const frames = Number(value);
	if (!isSafeIntegerInRange(frames, 1) || frames > WAVPACK_PCM_MAXIMUM_FRAMES) {
		throw new RangeError(
			`PCM chunk size must be an integer between 1 and ${WAVPACK_PCM_MAXIMUM_FRAMES} frames.`,
		);
	}
	return frames;
}

/** Check fixed storage extents when the source has declared enough geometry. */
export function assertSourcePcmChunkFrames(source: StorageRecord, index: number, frames: number): void {
	const total = Number(source.frameCount ?? source.frameLength ?? NaN);
	const stride = Number(source.chunkFrames ?? (Number(source.chunkCount) === 1 ? total : NaN));
	const hasTotal = isSafeIntegerInRange(total, 0);
	const hasStride = isSafeIntegerInRange(stride, 1);
	if (!isSafeIntegerInRange(frames, 1)
		|| (hasTotal && frames > total) || (hasStride && frames > stride)
		|| (hasTotal && hasStride && frames !== Math.min(stride, total - index * stride))) {
		throw new PcmStorageCorruptionError('The stored audio source chunk has invalid frame geometry.', 'PCM_RECORD_GEOMETRY');
	}
}

export function verifySourcePcmChunk(source: StorageRecord, index: number, chunk: SourcePcmChunk): SourcePcmChunk {
	assertSourcePcmChunkFrames(source, index, chunk.frames);
	const channelCount = Number(source.channelCount);
	if (Number(chunk.index) !== index || !Array.isArray(chunk.channels) || !chunk.channels.length
		|| (isSafeIntegerInRange(channelCount, 1) && chunk.channels.length !== channelCount)) {
		throw new PcmStorageCorruptionError('The stored audio source chunk has invalid index or channel geometry.', 'PCM_RECORD_GEOMETRY');
	}
	for (const channel of chunk.channels) {
		if (channel?.length !== chunk.frames) {
			throw new PcmStorageCorruptionError('The stored audio source channel has invalid frame geometry.', 'PCM_RECORD_GEOMETRY');
		}
	}
	return chunk;
}
