/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { MediaAssetCleanupError } from './media-asset-cleanup-error.ts';
import type { BlobLike } from './media-records.ts';
import { copyUint8ArrayToArrayBuffer } from './binary-copy.ts';
import { WAVPACK_PCM_MAXIMUM_ENCODED_BYTES } from '../wavpack/pcm.js';
import {
	OpfsSyncWorkerClient,
	takeOpfsTransferredReadBuffer,
	type OpfsSyncStoragePort,
	type OpfsSyncWriter,
} from './opfs-sync-worker-client.ts';
import {
	MAXIMUM_OPFS_SYNC_CHUNK_BYTES,
	type OpfsSyncOperationId,
} from './opfs-sync-worker-protocol.ts';

const throwIfAborted = createAbortGuard('OPFS storage was cancelled.');

export interface OpfsSyncRepositoryBridgeOptions {
	readonly client?: OpfsSyncStoragePort | null;
	readonly workerName?: string;
}

type StageWriterAbort = (writer: OpfsSyncWriter) => () => Promise<void>;

/** Optional worker route shared by the OPFS repository's six binary operation classes. */
export class OpfsSyncRepositoryBridge {
	readonly #client: OpfsSyncStoragePort | null;
	#availability: Promise<boolean> | null = null;

	constructor(options: OpfsSyncRepositoryBridgeOptions = {}) {
		this.#client = options.client === undefined
			? new OpfsSyncWorkerClient({ workerName: options.workerName })
			: options.client;
	}

	async snapshot(
		directory: FileSystemDirectoryHandle,
		operationId: OpfsSyncOperationId,
		path: string,
		signal?: AbortSignal,
	): Promise<Blob | null> {
		if (!await this.available(directory, signal)) return null;
		throwIfAborted(signal);
		try {
			const file = await this.#client!.snapshot(operationId, path, signal);
			throwIfAborted(signal);
			return file;
		} catch (error) {
			if (this.#workerIsAvailable()) throw error;
			throwIfAborted(signal);
			return null;
		}
	}

	async readable(
		directory: FileSystemDirectoryHandle,
		operationId: OpfsSyncOperationId,
		path: string,
		signal?: AbortSignal,
	): Promise<BlobLike | null> {
		const available = await this.available(directory, signal);
		throwIfAborted(signal);
		if (!available) return null;
		try {
			const initial = await this.#client!.read(operationId, path, { offset: 0, length: 0 }, signal);
			throwIfAborted(signal);
			return new OpfsSyncReadableBlob(this.#client!, directory, operationId, path, initial.size, 0, initial.size, signal);
		} catch {
			throwIfAborted(signal);
			return null;
		}
	}

	writeBlob(
		directory: FileSystemDirectoryHandle,
		operationId: OpfsSyncOperationId,
		path: string,
		blob: BlobLike,
		signal?: AbortSignal,
		stagedAbort?: StageWriterAbort,
	): Promise<boolean> {
		return this.#writeBody(directory, operationId, path, blob, signal, stagedAbort);
	}

	writeBytes(
		directory: FileSystemDirectoryHandle,
		operationId: OpfsSyncOperationId,
		path: string,
		bytes: ArrayBuffer,
		signal?: AbortSignal,
		stagedAbort?: StageWriterAbort,
	): Promise<boolean> {
		return this.#writeBody(directory, operationId, path, bytes, signal, stagedAbort);
	}

	async #writeBody(
		directory: FileSystemDirectoryHandle,
		operationId: OpfsSyncOperationId,
		path: string,
		body: BlobLike | ArrayBuffer,
		signal?: AbortSignal,
		stagedAbort?: StageWriterAbort,
	): Promise<boolean> {
		const writer = await this.openWriter(directory, operationId, path, signal);
		if (!writer) return false;
		let abort = () => writer.abort();
		try {
			abort = stagedAbort?.(writer) ?? abort;
			const size = body instanceof ArrayBuffer ? body.byteLength : body.size;
			for (let offset = 0; offset < size; offset += MAXIMUM_OPFS_SYNC_CHUNK_BYTES) {
				throwIfAborted(signal);
				const end = Math.min(size, offset + MAXIMUM_OPFS_SYNC_CHUNK_BYTES);
				const bytes = body instanceof ArrayBuffer
					? new Uint8Array(body, offset, end - offset)
					: new Uint8Array(await body.slice(offset, end).arrayBuffer());
				throwIfAborted(signal);
				if (bytes.byteLength !== end - offset) throw new Error('An OPFS Blob slice returned the wrong length.');
				await writer.write(bytes, signal);
			}
			throwIfAborted(signal);
			await writer.close(signal);
			return true;
		} catch (error) {
			try { await abort(); }
			catch (failure) {
				throw new MediaAssetCleanupError([error, failure], 'OPFS worker Blob write and cleanup both failed.');
			}
			if (this.#workerIsAvailable()) throw error;
			throwIfAborted(signal);
			return false;
		}
	}

	get ownsFailedOpenCleanup(): true | undefined { return this.#client?.ownsFailedOpenCleanup; }

	async openWriter(
		directory: FileSystemDirectoryHandle,
		operationId: OpfsSyncOperationId,
		path: string,
		signal?: AbortSignal,
	): Promise<OpfsSyncWriter | null> {
		if (!await this.available(directory, signal)) return null;
		throwIfAborted(signal);
		if (this.ownsFailedOpenCleanup) {
			let released = false;
			try {
				return await this.#client!.openWriter(operationId, path, signal, value => { released = value; });
			} catch (error) {
				if (released) throw error;
				throw new MediaAssetCleanupError([error], 'OPFS writer admission could not establish reclamation.');
			}
		}
		try {
			return await this.#client!.openWriter(operationId, path, signal);
		} catch (error) {
			if (!this.#workerIsAvailable()) return null;
			throw error;
		}
	}

	async remove(directory: FileSystemDirectoryHandle, path: string): Promise<boolean> {
		if (!await this.available(directory)) return false;
		// Once invoked, a lost removal reply cannot authorize another pathname removal.
		await this.#client!.remove(path);
		return true;
	}

	async removeBefore(directory: FileSystemDirectoryHandle, path: string, cutoff: number): Promise<boolean | undefined> {
		if (this.#client?.removeBefore && await this.available(directory)) return this.#client.removeBefore(path, cutoff);
		return undefined;
	}

	async removeExact(directory: FileSystemDirectoryHandle, path: string): Promise<'unavailable' | 'verified' | { error?: unknown }> {
		if (!await this.available(directory)) return 'unavailable';
		const client = this.#client!;
		try {
			if (client.removeExact) return await client.removeExact(path) ? 'verified' : {};
			await client.remove(path);
			return {};
		} catch (error) { return { error }; }
	}

	async available(directory: FileSystemDirectoryHandle, signal?: AbortSignal): Promise<boolean> {
		throwIfAborted(signal);
		if (!this.#client) return false;
		this.#availability ??= this.#client.initialize(directory).catch(() => false);
		const available = await this.#availability;
		throwIfAborted(signal);
		return available && this.#workerIsAvailable();
	}

	close(): void { this.#client?.close(); }

	#workerIsAvailable(): boolean {
		return this.#client?.isAvailable?.() ?? true;
	}
}

/**
 * A read view of the same bytes that no single caller's cancellation can reject, for reads whose
 * result is shared between readers with independent lifetimes.
 */
export function sharedReadable(file: BlobLike): BlobLike {
	return file instanceof OpfsSyncReadableBlob ? file.withoutSignal() : file;
}

/** Rebind request lifetime while retaining fresh positional reads and size checks. */
export function positionalReadableWithSignal(file: BlobLike, signal?: AbortSignal): BlobLike | null {
	return file instanceof OpfsSyncReadableBlob ? file.withSignal(signal) : null;
}

class OpfsSyncReadableBlob implements BlobLike {
	readonly type = '';

	constructor(
		readonly client: OpfsSyncStoragePort,
		readonly directory: FileSystemDirectoryHandle,
		readonly operationId: OpfsSyncOperationId,
		readonly path: string,
		readonly fileSize: number,
		readonly start: number,
		readonly size: number,
		readonly signal?: AbortSignal,
	) {}

	slice(startValue = 0, endValue = this.size, contentType = ''): BlobLike {
		const start = sliceIndex(startValue, this.size);
		const end = Math.max(start, sliceIndex(endValue, this.size));
		return new OpfsSyncReadableBlob(
			this.client,
			this.directory,
			this.operationId,
			this.path,
			this.fileSize,
			this.start + start,
			end - start,
			this.signal,
		).withType(contentType);
	}

	withoutSignal(): BlobLike {
		return this.withSignal();
	}

	withSignal(signal?: AbortSignal): BlobLike {
		if (this.signal === signal) return this;
		return new OpfsSyncReadableBlob(
			this.client, this.directory, this.operationId, this.path, this.fileSize, this.start, this.size, signal,
		);
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		if (this.size > MAXIMUM_OPFS_SYNC_CHUNK_BYTES && this.size <= WAVPACK_PCM_MAXIMUM_ENCODED_BYTES
			&& this.operationId === 'canonical-pcm-chunk-read') {
			const bytes = new Uint8Array(this.size);
			for (let offset = 0; offset < this.size; offset += MAXIMUM_OPFS_SYNC_CHUNK_BYTES) {
				const length = Math.min(MAXIMUM_OPFS_SYNC_CHUNK_BYTES, this.size - offset);
				const segment = await this.#readSegment(this.start + offset, length);
				bytes.set(segment instanceof ArrayBuffer ? new Uint8Array(segment) : segment, offset);
			}
			return bytes.buffer;
		}
		const segment = await this.#readSegment(this.start, this.size, true);
		return segment instanceof ArrayBuffer ? segment : copyUint8ArrayToArrayBuffer(segment);
	}

	async #readSegment(offset: number, length: number, takeBuffer = false): Promise<ArrayBuffer | Uint8Array> {
		throwIfAborted(this.signal);
		let result;
		try {
			result = await this.client.read(this.operationId, this.path, { offset, length }, this.signal);
		} catch {
			throwIfAborted(this.signal);
			const handle = await this.directory.getFileHandle(this.path);
			throwIfAborted(this.signal);
			const file = await handle.getFile();
			throwIfAborted(this.signal);
			if (file.size !== this.fileSize) throw fileChanged();
			const bytes = await file.slice(offset, offset + length).arrayBuffer();
			throwIfAborted(this.signal);
			if (bytes.byteLength !== length) throw shortRead();
			return bytes;
		}
		throwIfAborted(this.signal);
		if (result.size !== this.fileSize) throw fileChanged();
		if (result.bytes.byteLength !== length) throw shortRead();
		return (takeBuffer && takeOpfsTransferredReadBuffer(this.client, result)) || result.bytes;
	}

	withType(type: string): BlobLike {
		if (!type || /[^\u0020-\u007e]/u.test(type)) return this;
		return Object.freeze({
			size: this.size,
			type: type.toLowerCase(),
			slice: this.slice.bind(this),
			arrayBuffer: this.arrayBuffer.bind(this),
		});
	}
}

function fileChanged(): Error { return new Error('The OPFS file changed during a bounded read.'); }
function shortRead(): Error { return new Error('The OPFS range is truncated.'); }

function sliceIndex(value: number, size: number): number {
	const integer = Number.isFinite(value) ? Math.trunc(value) : 0;
	return integer < 0 ? Math.max(size + integer, 0) : Math.min(integer, size);
}
