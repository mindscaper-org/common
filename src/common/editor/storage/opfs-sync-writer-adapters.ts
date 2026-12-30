/* SPDX-License-Identifier: AGPL-3.0-only */

import type { StorageRecord } from './media-records.ts';
import {
	createOpfsPcmWriterLifecycle,
	type OpfsPcmWriter,
} from './opfs-pcm-writer-lifecycle.ts';
import type { OpfsSyncWriter } from './opfs-sync-worker-client.ts';
import { MAXIMUM_OPFS_SYNC_CHUNK_BYTES } from './opfs-sync-worker-protocol.ts';
import { byteViewOf } from '../../foundation/data-view.ts';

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
	let removal: Promise<void> | undefined;
	let discarding = false, released = false;
	return {
		path,
		write: (bytes, options = {}) => discarding ? Promise.reject(closedBinaryWriter())
			: writer.write(bytes, options.signal ?? defaultSignal),
		close: (options = {}) => discarding ? Promise.reject(closedBinaryWriter())
			: writer.close(options.signal ?? defaultSignal),
		abort: () => {
			discarding = true;
			return removal ??= Promise.resolve().then(async () => {
				if (writer.discard) return writer.discard();
				if (!released) {
					const removesPath = writer.abortRemovesPath;
					await writer.abort();
					released = true;
					if (removesPath) return;
				}
				await remove();
			}).catch((error: unknown) => { removal = undefined; throw error; });
		},
	};
}

function closedBinaryWriter(): Error {
	return new Error('The OPFS media writer is closed.');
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
		abortOpen: () => writer.abort(),
		abortRemovesPath: writer.abortRemovesPath,
		invalidate,
		remove: writer.discard?.bind(writer) ?? remove,
	});
}

function binaryBytes(value: unknown): Uint8Array {
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) {
		return byteViewOf(value);
	}
	throw new TypeError('A binary OPFS container write is required.');
}
