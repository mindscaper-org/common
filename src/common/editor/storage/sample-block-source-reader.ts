/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import type { StorageRecord } from './media-records.ts';
import { normalizePcmChunkFrames, verifySourcePcmChunk } from './pcm-chunk-geometry.ts';
import { assertSampleBlockBacking, validateSampleBlockLayout, type SampleBlockReference } from './sample-block-source.ts';
import type { SourcePcmChunk } from './source-read-repository.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';

const throwIfAborted = createAbortGuard('Sample-block source reading was cancelled.');
const INCOMPLETE_BACKING_PCM = 'Incomplete sample-block backing PCM.';

export type SampleBlockSourceReader = (
	chunkIndex: number, read: (chunkIndex: number) => Promise<SourcePcmChunk>, signal?: AbortSignal,
) => Promise<SourcePcmChunk>;

interface SampleBlockReadLayout {
	readonly frameCount: number;
	readonly chunkFrames: number;
	readonly poolChunkFrames: number;
	readonly channels: readonly (readonly SampleBlockReference[])[];
	readonly pool: StorageRecord;
}

/** Validate the captured reference map once per owned session. */
export function prepareSampleBlockSourceReader(source: StorageRecord, base: StorageRecord): SampleBlockSourceReader {
	assertSampleBlockBacking(base);
	const frameCount = source.frameCount ?? source.frameLength;
	const chunkFrames = normalizePcmChunkFrames(source.chunkFrames);
	const poolChunkFrames = normalizePcmChunkFrames(base.chunkFrames);
	const channels = source.sampleBlockChannels;
	const poolFrames = base.frameCount ?? base.frameLength;
	if (typeof frameCount !== 'number' || !isSafeIntegerInRange(frameCount, 1)
		|| typeof poolFrames !== 'number' || !isSafeIntegerInRange(poolFrames, 1)) {
		throw new Error('Sample-block geometry must be a positive safe integer.');
	}
	validateSampleBlockLayout(channels, source.channelCount, frameCount, poolFrames, INCOMPLETE_BACKING_PCM);
	const layout = { frameCount, chunkFrames, poolChunkFrames, channels, pool: base };
	return (chunkIndex, read, signal) => assembleSampleBlockChunk(layout, chunkIndex, read, signal);
}

export async function readSampleBlockSourceChunk(
	source: StorageRecord, base: StorageRecord, chunkIndex: number,
	read: (chunkIndex: number) => Promise<SourcePcmChunk>, signal?: AbortSignal,
): Promise<SourcePcmChunk> {
	throwIfAborted(signal);
	return prepareSampleBlockSourceReader(source, base)(chunkIndex, read, signal);
}

/** Assemble only the requested output window, retaining at most its backing chunks. */
async function assembleSampleBlockChunk(
	{ frameCount, chunkFrames, poolChunkFrames, channels: channelBlocks, pool }: SampleBlockReadLayout,
	chunkIndex: number, read: (chunkIndex: number) => Promise<SourcePcmChunk>, signal?: AbortSignal,
): Promise<SourcePcmChunk> {
	throwIfAborted(signal);
	const offset = chunkIndex * chunkFrames;
	const frames = Math.min(chunkFrames, frameCount - offset);
	if (!isSafeIntegerInRange(chunkIndex, 0) || frames <= 0) throw new RangeError('Sample-block chunk does not exist.');
	const channels: Float32Array[] = [];
	// A tiny cache helps stereo references without retaining a fragmented window's entire pool.
	const cache = new Map<number, SourcePcmChunk>();
	for (const blocks of channelBlocks) {
		const output = new Float32Array(frames);
		let index = firstOverlappingBlock(blocks, offset);
		for (; index < blocks.length; index += 1) {
			const block = blocks[index]!;
			if (block.start >= offset + frames) break;
			if (block.poolStartFrame === null) continue;
			const start = Math.max(offset, block.start);
			const end = Math.min(offset + frames, block.start + block.frameCount);
			for (let position = start; position < end;) {
				const poolFrame = block.poolStartFrame + position - block.start;
				const poolIndex = Math.floor(poolFrame / poolChunkFrames);
				let chunk = cache.get(poolIndex);
				if (!chunk) {
					throwIfAborted(signal);
					chunk = await read(poolIndex);
					throwIfAborted(signal);
					verifySourcePcmChunk(pool, poolIndex, chunk);
					if (cache.size >= 4) cache.delete(cache.keys().next().value!);
					cache.set(poolIndex, chunk);
				}
				const inChunk = poolFrame % poolChunkFrames;
				const count = Math.min(end - position, chunk.frames - inChunk);
				if (count <= 0) throw new Error(INCOMPLETE_BACKING_PCM);
				output.set(chunk.channels[0]!.subarray(inChunk, inChunk + count), position - offset);
				position += count;
			}
		}
		channels.push(output);
	}
	return { index: chunkIndex, frames, channels };
}

function firstOverlappingBlock(blocks: readonly SampleBlockReference[], offset: number): number {
	let low = 0, high = blocks.length;
	while (low < high) {
		const middle = Math.floor((low + high) / 2), block = blocks[middle]!;
		if (block.start + block.frameCount <= offset) low = middle + 1;
		else high = middle;
	}
	return low;
}
