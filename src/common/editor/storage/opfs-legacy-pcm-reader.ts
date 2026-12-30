/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { PcmStorageCorruptionError } from '../wavpack/pcm.js';
import type { BlobLike, StorageRecord } from './media-records.ts';
import type { PcmChunk, PcmChunkSelection } from './opfs-repository.ts';
import { assertSourcePcmChunkFrames } from './pcm-chunk-geometry.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';

const throwIfAborted = createAbortGuard('Audio storage was cancelled.');

export interface LegacyOpfsPcmReadOptions {
	readonly signal?: AbortSignal;
	readonly select?: PcmChunkSelection;
	readonly firstIndex?: number;
}

export async function* readLegacyOpfsPcmChunks(
	openFile: () => Promise<BlobLike>,
	source: StorageRecord,
	{ signal, select, firstIndex = 0 }: LegacyOpfsPcmReadOptions = {},
): AsyncGenerator<PcmChunk> {
	throwIfAborted(signal);
	const file = await openFile();
	throwIfAborted(signal);
	const expectedChannels = Number(source.channelCount);
	let offset = 0;
	let index = 0;
	while (offset < file.size) {
		throwIfAborted(signal);
		if (file.size - offset < 8) throw new Error('The local audio source is truncated.');
		const header = await readLegacyPcmHeader(file, offset, signal);
		throwIfAborted(signal);
		const frames = header.getUint32(0, true);
		const channelCount = header.getUint16(4, true);
		offset += 8;
		const channelBytes = frames * Float32Array.BYTES_PER_ELEMENT;
		if (!frames || !channelCount || offset + channelBytes * channelCount > file.size) {
			throw new Error('The local audio source contains an invalid chunk.');
		}
		if (isSafeIntegerInRange(expectedChannels, 1) && channelCount !== expectedChannels) {
			throw new PcmStorageCorruptionError('The legacy audio source chunk has an invalid channel count.', 'PCM_RECORD_GEOMETRY');
		}
		assertSourcePcmChunkFrames(source, index, frames);
		if (index >= firstIndex) {
			const chunk = (select && await select(index, frames)) ?? {
				index, frames, channels: await readLegacyPlanarPayload(file, offset, frames, channelCount, signal),
			};
			throwIfAborted(signal);
			yield chunk;
		}
		offset += channelBytes * channelCount;
		index += 1;
	}
}

export async function readLegacyOpfsPcmChunk(
	openFile: () => Promise<BlobLike>, source: StorageRecord, chunkIndex: number, signal?: AbortSignal,
): Promise<PcmChunk> {
	if (!isSafeIntegerInRange(chunkIndex, 0)) throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
	throwIfAborted(signal);
	const chunkFrames = nonNegativeInteger(source.chunkFrames, 0);
	const channelCount = nonNegativeInteger(source.channelCount, 0);
	if (!chunkFrames || !channelCount) {
		for await (const chunk of readLegacyOpfsPcmChunks(openFile, source, { signal, firstIndex: chunkIndex })) return chunk;
		throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
	}
	const file = await openFile();
	throwIfAborted(signal);
	const fullChunkBytes = 8 + chunkFrames * channelCount * Float32Array.BYTES_PER_ELEMENT;
	let offset = chunkIndex * fullChunkBytes;
	if (file.size - offset < 8) throw new Error('The local audio source is truncated.');
	const header = await readLegacyPcmHeader(file, offset, signal);
	throwIfAborted(signal);
	const frames = header.getUint32(0, true);
	const storedChannelCount = header.getUint16(4, true);
	if (!frames || frames > chunkFrames || storedChannelCount !== channelCount) {
		throw new Error('The local audio source contains an invalid chunk.');
	}
	assertSourcePcmChunkFrames(source, chunkIndex, frames);
	offset += 8;
	const channelBytes = frames * Float32Array.BYTES_PER_ELEMENT;
	if (offset + channelBytes * channelCount > file.size) throw new Error('The local audio source is truncated.');
	const channels = await readLegacyPlanarPayload(file, offset, frames, channelCount, signal);
	return { index: chunkIndex, frames, channels };
}

async function readLegacyPcmHeader(file: BlobLike, offset: number, signal?: AbortSignal): Promise<DataView> {
	const bytes = await file.slice(offset, offset + 8).arrayBuffer();
	throwIfAborted(signal);
	if (bytes.byteLength !== 8) throw new Error('The local audio source is truncated.');
	return new DataView(bytes);
}

async function readLegacyPlanarPayload(
	file: BlobLike,
	offset: number,
	frames: number,
	channelCount: number,
	signal?: AbortSignal,
): Promise<readonly Float32Array[]> {
	throwIfAborted(signal);
	const channelBytes = frames * Float32Array.BYTES_PER_ELEMENT;
	const bytes = await file.slice(offset, offset + channelBytes * channelCount).arrayBuffer();
	throwIfAborted(signal);
	if (bytes.byteLength !== channelBytes * channelCount) throw new Error('The local audio source is truncated.');
	return Array.from({ length: channelCount }, (_, channel) => new Float32Array(
		bytes.slice(channel * channelBytes, (channel + 1) * channelBytes),
	));
}

function nonNegativeInteger(value: unknown, fallback: number): number {
	return Number.isFinite(value) && Number(value) >= 0 ? Math.floor(Number(value)) : fallback;
}
