/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import type { PcmContainerIndex, PcmContainerExpectation } from '../wavpack/container-index.ts';
import type { BlobLike, StorageRecord } from './media-records.ts';
import { sharedReadable } from './opfs-sync-repository-bridge.ts';

const MAXIMUM_CACHED_FILES = 64;
const MAXIMUM_CACHED_PACKETS = 32_768;
const throwIfAborted = createAbortGuard('Audio storage was cancelled.');

type IndexReader = typeof import('../wavpack/container-index.ts');
export type OpfsPcmContainerIndex = PcmContainerIndex;

interface IndexIdentity {
	readonly sourceToken: unknown;
	readonly fileSize: number;
	readonly lastModified: unknown;
}

interface PendingIndex {
	readonly identity: IndexIdentity;
	readonly file: BlobLike;
	readers: number;
	header?: ReturnType<IndexReader['readPcmContainerHeader']>;
	layout?: ReturnType<IndexReader['readPcmContainerLayout']>;
	index?: Promise<PcmContainerIndex>;
}

interface SettledIndex {
	readonly identity: IndexIdentity;
	readonly index: PcmContainerIndex;
}

/** Share physical reads between compatible requests while admitting each caller's metadata independently. */
export class OpfsPcmIndexCache {
	readonly #pending = new Map<string, PendingIndex>();
	readonly #settled = new Map<string, SettledIndex>();
	#reader: IndexReader | undefined;
	#retainedPackets = 0;

	async get(path: string, source: StorageRecord, file: BlobLike, signal?: AbortSignal): Promise<PcmContainerIndex> {
		throwIfAborted(signal);
		const identity = {
			sourceToken: source.sourceToken, fileSize: file.size, lastModified: 'lastModified' in file ? file.lastModified : undefined,
		};
		const expected: PcmContainerExpectation = {
			expectedChannelCount: source.channelCount, expectedSampleRate: source.sampleRate, expectedChunkFrames: source.chunkFrames,
			expectedChunkCount: source.chunkCount, expectedFrameCount: source.frameCount ?? source.frameLength,
		};
		const settled = this.#settled.get(path);
		if (settled && this.#reader && sameIdentity(settled.identity, identity)) {
			const { index } = settled;
			this.#reader.assertPcmContainerHeader(index, expected);
			this.#reader.assertPcmContainerLayout(index, expected);
			this.#reader.assertPcmContainerFrameCount(index, expected);
			this.#settled.delete(path);
			this.#settled.set(path, settled);
			return index;
		}
		let reading = this.#pending.get(path);
		if (!reading || !sameIdentity(reading.identity, identity)) {
			this.invalidate(path);
			reading = { identity, file: sharedReadable(file), readers: 0 };
			this.#pending.set(path, reading);
		}
		reading.readers++;
		try {
			const reader = this.#reader ??= await import('../wavpack/container-index.ts');
			throwIfAborted(signal);
			const header = await (reading.header ??= reader.readPcmContainerHeader(reading.file));
			throwIfAborted(signal);
			reader.assertPcmContainerHeader(header, expected);
			const layout = await (reading.layout ??= reader.readPcmContainerLayout(reading.file, header));
			throwIfAborted(signal);
			reader.assertPcmContainerLayout(layout, expected);
			const index = await (reading.index ??= reader.readPcmContainerEntries(reading.file, layout));
			if (this.#pending.get(path) === reading) {
				this.#pending.delete(path);
				this.#retain(path, { identity, index });
			}
			throwIfAborted(signal);
			reader.assertPcmContainerFrameCount(index, expected);
			return index;
		} finally {
			reading.readers--;
			if (!reading.readers && this.#pending.get(path) === reading) this.#pending.delete(path);
		}
	}

	invalidate(path: string): void {
		this.#pending.delete(path);
		this.#removeSettled(path);
	}

	clear(): void {
		this.#pending.clear();
		this.#settled.clear();
		this.#retainedPackets = 0;
	}

	#retain(path: string, entry: SettledIndex): void {
		const packets = entry.index.entries.length;
		if (packets > MAXIMUM_CACHED_PACKETS) return;
		while (this.#settled.size >= MAXIMUM_CACHED_FILES || this.#retainedPackets + packets > MAXIMUM_CACHED_PACKETS) {
			this.#removeSettled(this.#settled.keys().next().value!);
		}
		this.#settled.set(path, entry);
		this.#retainedPackets += packets;
	}

	#removeSettled(path: string): void {
		const entry = this.#settled.get(path);
		if (!entry) return;
		this.#settled.delete(path);
		this.#retainedPackets -= entry.index.entries.length;
	}
}

function sameIdentity(left: IndexIdentity, right: IndexIdentity): boolean {
	return left.sourceToken === right.sourceToken && left.fileSize === right.fileSize && left.lastModified === right.lastModified;
}
