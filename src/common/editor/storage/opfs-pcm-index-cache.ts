/* SPDX-License-Identifier: AGPL-3.0-only */

import { parsePcmContainerIndex } from '../wavpack/container.js';
import type { BlobLike } from './media-records.ts';
import { sharedReadable } from './opfs-sync-repository-bridge.ts';

const MAXIMUM_CACHED_FILES = 64;
const MAXIMUM_CACHED_PACKETS = 32_768;

export type OpfsPcmContainerIndex = Awaited<ReturnType<typeof parsePcmContainerIndex>>;

interface IndexIdentity {
	readonly sourceToken: unknown;
	readonly fileSize: number;
	readonly lastModified: unknown;
}

interface IndexEntry<Value> {
	readonly identity: IndexIdentity;
	readonly index: Value;
}

/** Share current parses and retain a bounded working set of completed indexes. */
export class OpfsPcmIndexCache {
	readonly #pending = new Map<string, IndexEntry<Promise<OpfsPcmContainerIndex>>>();
	readonly #settled = new Map<string, IndexEntry<OpfsPcmContainerIndex>>();
	#retainedPackets = 0;

	get(path: string, sourceToken: unknown, file: BlobLike): OpfsPcmContainerIndex | Promise<OpfsPcmContainerIndex> {
		const identity = {
			sourceToken, fileSize: file.size, lastModified: 'lastModified' in file ? file.lastModified : undefined,
		};
		const settled = this.#settled.get(path);
		if (settled && sameIdentity(settled.identity, identity)) {
			this.#settled.delete(path);
			this.#settled.set(path, settled);
			return settled.index;
		}
		const pending = this.#pending.get(path);
		if (pending && sameIdentity(pending.identity, identity)) return pending.index;

		this.invalidate(path);
		const index = parsePcmContainerIndex(sharedReadable(file));
		const reading = { identity, index };
		this.#pending.set(path, reading);
		void index.then(
			parsed => {
				if (this.#pending.get(path) !== reading) return;
				this.#pending.delete(path);
				this.#retain(path, { identity, index: parsed });
			},
			() => { if (this.#pending.get(path) === reading) this.#pending.delete(path); },
		);
		return index;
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

	#retain(path: string, entry: IndexEntry<OpfsPcmContainerIndex>): void {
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
