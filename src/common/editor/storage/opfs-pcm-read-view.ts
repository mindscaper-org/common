/* SPDX-License-Identifier: AGPL-3.0-only */

import { containerCodecToEncoding, readPcmContainerPayload } from '../wavpack/container.js';
import { pcmRawByteLength } from '../wavpack/pcm.js';
import type { BlobLike, StorageRecord } from './media-records.ts';
import { positionalReadableWithSignal } from './opfs-sync-repository-bridge.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';

export interface PcmContainerReadEntry {
	readonly index: number;
	readonly offset: number;
	readonly frames: number;
	readonly codec: number;
	readonly pcmCrc32: number;
	readonly length: number;
}

interface PcmChunk {
	readonly index: number;
	readonly frames: number;
	readonly channels: readonly Float32Array[];
}

export type DecodePcmContainerChunk = (
	record: Record<string, unknown>, source: StorageRecord,
	signal: AbortSignal | undefined, priority: string,
) => Promise<PcmChunk>;

export interface OpfsPcmReadView {
	readonly maximumConcurrentReads: 1 | 2;
	chunk(chunkIndex: number, signal?: AbortSignal, priority?: string): Promise<PcmChunk>;
	release(): Promise<void>;
}

const concurrencyByEntries = new WeakMap<readonly PcmContainerReadEntry[], Readonly<{ channelCount: number; maximum: 1 | 2 }>>();

export function assertOpfsPcmChunkIndex(chunkIndex: number): void {
	if (!isSafeIntegerInRange(chunkIndex, 0)) throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
}

/** Retain only a fresh positional reader; browser File snapshots cannot enter this view. */
export function createOpfsPcmReadView(
	file: BlobLike, index: Readonly<{ entries: readonly PcmContainerReadEntry[] }>,
	source: StorageRecord, decode: DecodePcmContainerChunk,
): OpfsPcmReadView {
	let retainedFile: BlobLike | null = file;
	let retainedIndex: typeof index | null = index;
	const channelCount = Number(source.channelCount);
	const known = concurrencyByEntries.get(index.entries);
	const maximum = known?.channelCount === channelCount ? known.maximum : boundedPositionalReadConcurrency(index.entries, channelCount);
	if (Object.isFrozen(index.entries) && known?.channelCount !== channelCount) {
		concurrencyByEntries.set(index.entries, { channelCount, maximum });
	}
	return Object.freeze({
		maximumConcurrentReads: maximum,
		async chunk(chunkIndex: number, signal?: AbortSignal, priority = 'foreground'): Promise<PcmChunk> {
			signal?.throwIfAborted();
			assertOpfsPcmChunkIndex(chunkIndex);
			const currentFile = retainedFile && positionalReadableWithSignal(retainedFile, signal);
			if (!currentFile || !retainedIndex) throw new Error('The OPFS PCM read view was released.');
			const entry = retainedIndex.entries[chunkIndex];
			if (!entry) throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
			const payload = await readPcmContainerPayload(currentFile, entry, { signal });
			const chunk = await decode(containerRecord(entry, payload), source, signal, priority);
			signal?.throwIfAborted();
			if (!retainedFile) throw new Error('The OPFS PCM read view was released.');
			return chunk;
		},
		release(): Promise<void> { retainedFile = null; retainedIndex = null; return Promise.resolve(); },
	});
}

/** Count encoded input plus two decoded representations before admitting two packets. */
export function boundedPositionalReadConcurrency(
	entries: readonly Pick<PcmContainerReadEntry, 'frames' | 'length'>[], channelCount: number,
): 1 | 2 {
	const packetLimit = 32 * 1024 ** 2;
	return entries.length > 0 && entries.every(entry => {
		const bytes = entry.length + 2 * pcmRawByteLength(entry.frames, channelCount);
		return isSafeIntegerInRange(bytes, 1) && bytes <= packetLimit;
	}) ? 2 : 1;
}

export function containerRecord(entry: PcmContainerReadEntry, payload: Uint8Array<ArrayBuffer>): Record<string, unknown> {
	return { index: entry.index, frames: entry.frames, encoding: containerCodecToEncoding(entry.codec), payload: payload.buffer, pcmCrc32: entry.pcmCrc32 };
}
