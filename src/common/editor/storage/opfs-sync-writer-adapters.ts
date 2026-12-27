/* SPDX-License-Identifier: AGPL-3.0-only */

import type { StorageRecord } from './media-records.ts';
import {
	createOpfsPcmWriterLifecycle,
	type OpfsPcmWriter,
} from './opfs-pcm-writer-lifecycle.ts';
import type { OpfsSyncWriter } from './opfs-sync-worker-client.ts';
import { MAXIMUM_OPFS_SYNC_CHUNK_BYTES } from './opfs-sync-worker-protocol.ts';

export function syncBinaryWriter(
	path: string,
	writer: OpfsSyncWriter,
	remove: () => Promise<void>,
	defaultSignal?: AbortSignal,
): Readonly<{
	path: string;
	write(bytes: Uint8Array, options?: Readonly<{ signal?: AbortSignal }>): Promise<void>;
	close(options?: Readonly<{ signal?: AbortSignal }>): Promise<void>;
	abort(): Promise<void>;
}> {
	let closed = false;
	let removal: Promise<void> | null = null;
	return {
		path,
		write: (bytes, options = {}) => writer.write(bytes, options.signal ?? defaultSignal),
		close: async (options = {}) => {
			await writer.close(options.signal ?? defaultSignal);
			closed = true;
		},
		abort: () => {
			// An admitted abort removes its writer's generation in the worker.
			// Explicit rollback after acknowledged close still owns the staged path.
			const releasePath = closed || !writer.abortRemovesPath ? remove : undefined;
			return removal ??= Promise.resolve().then(() => writer.abort()).then(releasePath);
		},
	};
}

export function syncPcmWriter(
	path: string,
	writer: OpfsSyncWriter,
	metadata: StorageRecord,
	invalidate: () => void,
	remove: () => Promise<void>,
): OpfsPcmWriter {
	const writable = {
		async write(input: unknown): Promise<void> {
			const bytes = binaryBytes(input);
			for (let offset = 0; offset < bytes.byteLength; offset += MAXIMUM_OPFS_SYNC_CHUNK_BYTES) {
				await writer.write(bytes.subarray(offset, Math.min(bytes.byteLength, offset + MAXIMUM_OPFS_SYNC_CHUNK_BYTES)));
			}
		},
		close: () => writer.close(),
	};
	return createOpfsPcmWriterLifecycle({
		path,
		metadata,
		writable,
		closeEmpty: () => writer.close(),
		abortOpen: () => writer.abort(),
		abortRemovesPath: writer.abortRemovesPath,
		invalidate,
		remove,
	});
}

function binaryBytes(value: unknown): Uint8Array {
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	throw new TypeError('A binary OPFS container write is required.');
}
