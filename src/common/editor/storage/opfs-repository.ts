/* SPDX-License-Identifier: AGPL-3.0-only */

import { MediaAssetCleanupError } from './media-asset-cleanup-error.ts';
import type { OpfsBinaryInspection } from './opfs-binary-inspection.ts';
import { readExistingOpfsEntry, readExistingOpfsFile } from './opfs-existing-entry.ts';
import type { OpfsBlobWritePlan } from './opfs-blob-write-plan.ts';
import { hasOpfsErrorName, isOpfsOwnershipConflict, normalizeOpfsWorkerPath, opfsNativeExceptionName } from './opfs-sync-worker-protocol.ts';

import { readVideoDerivativeBytePayload } from './video-derivative-payload.ts';
import {
	PCM_CONTAINER_EXTENSION,
	readPcmContainerPayload,
} from '../wavpack/container.js';
import { PcmStorageCorruptionError } from '../wavpack/pcm.js';
import { createAbortGuard } from '../../foundation/abort-error.ts';
import {
	blobWithMimeType,
	type BlobLike,
	type StorageRecord,
} from './media-records.ts';
import type { OpfsPcmWriter } from './opfs-pcm-writer-lifecycle.ts';
import { OpfsSyncRepositoryBridge } from './opfs-sync-repository-bridge.ts';
import type { OpfsSyncStoragePort } from './opfs-sync-worker-client.ts';
import type { OpfsSyncOperationId } from './opfs-sync-worker-protocol.ts';
import { syncBinaryWriter, syncPcmWriter } from './opfs-sync-writer-adapters.ts';
import { assertOpfsPcmChunkIndex, containerRecord, createOpfsPcmReadView, type OpfsPcmReadView } from './opfs-pcm-read-view.ts';
import { OpfsPcmIndexCache, type OpfsPcmContainerIndex } from './opfs-pcm-index-cache.ts';
import type { LegacyOpfsPcmReadOptions } from './opfs-legacy-pcm-reader.ts';

export const DEFAULT_OPFS_DIRECTORY_NAME = 'audio-editor-sources';
const throwIfAborted = createAbortGuard('Audio storage was cancelled.');

export interface PcmChunk {
	readonly index: number;
	readonly frames: number;
	readonly channels: readonly Float32Array[];
}

export type PcmChunkSelection = (index: number, frames: number) => Promise<PcmChunk | undefined>;

export interface OpfsBinaryWriter {
	readonly path: string;
	write(bytes: Uint8Array, options?: Readonly<{ signal?: AbortSignal }>): Promise<void>;
	close(options?: Readonly<{ signal?: AbortSignal }>): Promise<void>;
	abort(): Promise<void>;
}

export interface OpfsBinaryWriterPlan {
	readonly path: string;
	readonly ownsFailedOpenCleanup?: true;
	open(): Promise<OpfsBinaryWriter | null>;
}

type DecodeChunk = (
	record: Record<string, unknown>,
	source: StorageRecord,
	signal: AbortSignal | undefined,
	priority: string,
) => Promise<PcmChunk>;

export interface OpfsRepositoryOptions {
	readonly preferOpfs: boolean;
	readonly storageManager?: StorageManager | null;
	readonly opfsRoot?: FileSystemDirectoryHandle | null;
	readonly opfsDirectoryName?: string;
	readonly opfsWorkerName?: string;
	readonly syncWorkerClient?: OpfsSyncStoragePort | null;
}

/** Origin-private binary and PCM-container storage. */
export class OpfsRepository {
	readonly #options: OpfsRepositoryOptions;
	#directoryHandle?: FileSystemDirectoryHandle;
	#rootLookup?: Promise<FileSystemDirectoryHandle | null | undefined>;
	readonly #directoryLookups = new Map<boolean, Promise<FileSystemDirectoryHandle | null>>();
	readonly #indexCache = new OpfsPcmIndexCache();
	readonly #sync: OpfsSyncRepositoryBridge;

	constructor(options: OpfsRepositoryOptions) {
		this.#options = options;
		this.#sync = new OpfsSyncRepositoryBridge({
			client: options.syncWorkerClient,
			workerName: options.opfsWorkerName,
		});
	}

	async directory(): Promise<FileSystemDirectoryHandle | null> {
		try { return await this.#openDirectory(true); }
		catch { return null; }
	}

	async #openDirectory(create: boolean, signal?: AbortSignal): Promise<FileSystemDirectoryHandle | null> {
		throwIfAborted(signal);
		if (!this.#options.preferOpfs) throw unavailable();
		if (this.#directoryHandle) return this.#directoryHandle;
		try {
			const root = this.#options.opfsRoot ?? await (this.#rootLookup ??= Promise.resolve()
				.then(() => this.#options.storageManager?.getDirectory?.())
				.catch((error: unknown) => {
					if (opfsNativeExceptionName(error) === 'NotFoundError') throw unavailable(error);
					throw error;
				})
				.finally(() => { this.#rootLookup = undefined; }));
			throwIfAborted(signal);
			if (typeof root?.getDirectoryHandle !== 'function') throw unavailable();
			if (this.#directoryHandle) return this.#directoryHandle;
			let pending = this.#directoryLookups.get(create);
			if (!pending) {
				const open = () => root.getDirectoryHandle(
					this.#options.opfsDirectoryName ?? DEFAULT_OPFS_DIRECTORY_NAME, { create },
				);
				pending = (create ? Promise.resolve().then(open) : readExistingOpfsEntry(open))
					.then(directory => {
						if (directory) this.#directoryHandle = directory;
						return directory;
					})
					.finally(() => { this.#directoryLookups.delete(create); });
				this.#directoryLookups.set(create, pending);
			}
			const directory = await pending;
			throwIfAborted(signal);
			return directory;
		} catch (error) {
			throwIfAborted(signal);
			throw error;
		}
	}

	async binaryFileSnapshot(path: string, signal?: AbortSignal): Promise<File | null> {
		const directory = await this.#openDirectory(false, signal);
		throwIfAborted(signal);
		return directory ? readExistingOpfsFile(directory, path, signal) : null;
	}

	async loadBinaryRecord(
		record: StorageRecord,
		missingMessage: string,
		operationId: OpfsSyncOperationId = 'media-asset-chunk-read',
		signal?: AbortSignal,
	): Promise<BlobLike> {
		throwIfAborted(signal);
		const bytes = readVideoDerivativeBytePayload(record);
		if (bytes) return bytes;
		if (record.storage !== 'opfs') {
			if (!record.blob) throw new Error(missingMessage);
			return blobWithMimeType(record.blob as BlobLike, record.mimeType);
		}
		const path = record.path;
		if (!path) throw new Error(missingMessage);
		const directory = await this.#openDirectory(false, signal);
		throwIfAborted(signal);
		if (!directory) throw new Error(missingMessage);
		const snapshot = await this.#sync.snapshot(directory, operationId, path, signal).catch((error: unknown) => {
			throwIfAborted(signal);
			// A transported worker name is only a reason to check the native directory.
			if (hasOpfsErrorName(error, 'NotFoundError')) return null;
			throw error;
		}) ?? await readExistingOpfsFile(directory, path, signal);
		throwIfAborted(signal);
		if (!snapshot) throw new Error(missingMessage);
		return blobWithMimeType(snapshot, record.mimeType);
	}

	async inspectBinaryRecord(record: StorageRecord, options: Readonly<{ signal?: AbortSignal }> = {}): Promise<OpfsBinaryInspection> {
		throwIfAborted(options.signal);
		const { inspectOpfsBinaryRecord } = await import('./opfs-binary-inspection.ts');
		return inspectOpfsBinaryRecord(record, {
			preferOpfs: this.#options.preferOpfs,
			opfsRoot: this.#options.opfsRoot,
			storageManager: this.#options.storageManager,
			opfsDirectoryName: this.#options.opfsDirectoryName ?? DEFAULT_OPFS_DIRECTORY_NAME,
		}, options.signal);
	}

	async planBlobWrite(
		prefix: string,
		options: Readonly<{ signal?: AbortSignal; operationId?: OpfsSyncOperationId; exactCleanup?: boolean }> = {},
	): Promise<OpfsBlobWritePlan | null> {
		throwIfAborted(options.signal);
		const directory = await this.directory();
		throwIfAborted(options.signal);
		if (!directory?.getFileHandle) return null;
		const { createOpfsBlobWritePlan } = await import('./opfs-blob-write-plan.ts');
		throwIfAborted(options.signal);
		return createOpfsBlobWritePlan(directory, prefix, this.#sync, options);
	}

	async writeBlob(
		prefix: string, blob: BlobLike,
		options: Readonly<{ signal?: AbortSignal; operationId?: OpfsSyncOperationId }> = {},
	): Promise<{ path: string } | null> {
		const plan = await this.planBlobWrite(prefix, { ...options, exactCleanup: false });
		if (!plan) return null;
		try { await plan.write(blob); return { path: plan.path }; }
		catch {
			await plan.discard().catch(() => undefined);
			throwIfAborted(options.signal);
			return null;
		}
	}

	async planBinaryWriter(
		prefix: string,
		{ signal, exactCleanup }: { readonly signal?: AbortSignal; readonly exactCleanup?: boolean } = {},
	): Promise<OpfsBinaryWriterPlan | null> {
		throwIfAborted(signal);
		const directory = await this.directory();
		throwIfAborted(signal);
		if (!directory?.getFileHandle) return null;
		const stem = String(prefix || 'media').replace(/[^a-z0-9._-]+/giu, '-').slice(0, 80);
		const path = `${stem}-${createId('asset').replace(/[^a-z0-9._-]+/giu, '-')}.blob`;
		if (await this.#sync.available(directory)) {
			const ownsFailedOpenCleanup = this.#sync.ownsFailedOpenCleanup;
			return {
				path,
				...(ownsFailedOpenCleanup && { ownsFailedOpenCleanup }),
				open: async () => {
					const writer = await this.#sync.openWriter(directory, 'media-asset-chunk-write', path, signal)
						.catch(async (error: unknown) => {
							if (MediaAssetCleanupError.is(error)) throw error;
							if (ownsFailedOpenCleanup) throwIfAborted(signal);
							if (isOpfsOwnershipConflict(error)) throw error;
							if (!ownsFailedOpenCleanup) await this.deletePath(path);
							throwIfAborted(signal);
							return null;
						});
					return writer
						? syncBinaryWriter(path, writer, () => exactCleanup ? this.deletePathExact(path) : this.deletePath(path), signal)
						: null;
				},
			};
		}
		return {
			path,
			ownsFailedOpenCleanup: true,
			open: async () => (await import('./opfs-async-repository.ts')).openAsyncBinaryWriter(directory, path, signal, exactCleanup),
		};
	}

	async deleteBinaryRecords(records: readonly (StorageRecord | null | undefined)[]): Promise<void> {
		for (const record of records || []) {
			if (record?.storage === 'opfs' && record.path) await this.deletePath(record.path);
		}
	}

	async deletePath(path: string | null | undefined): Promise<void> {
		if (!path) return;
		this.#indexCache.invalidate(path);
		const directory = await this.directory();
		try {
			if (!directory || await this.#sync.remove(directory, path)) return;
			await (await import('./opfs-async-repository.ts')).removeAsyncOpfsPath(directory, path);
		} catch { /* Missing and orphaned files are harmless. */ }
	}

	/** Delete a durably referenced path, reconciling acknowledgement loss and surfacing retained bodies. */
	async deletePathExact(pathValue: string): Promise<void> {
		const path = normalizeOpfsWorkerPath(pathValue);
		this.#indexCache.invalidate(path);
		const { deleteOpfsBlobPathExact } = await import('./opfs-blob-write-plan.ts');
		await deleteOpfsBlobPathExact(await this.directory(), this.#sync, path);
	}

	invalidate(path: string | null | undefined): void {
		if (path) this.#indexCache.invalidate(path);
	}

	async createPcmWriter(token: string, metadata: StorageRecord = {}): Promise<OpfsPcmWriter | null> {
		const directory = await this.directory();
		if (!directory?.getFileHandle) return null;
		const path = `${token.replace(/[^a-z0-9._-]+/giu, '-')}${PCM_CONTAINER_EXTENSION}`;
		const invalidate = () => this.invalidate(path);
		const syncWriter = await this.#sync.openWriter(directory, 'canonical-pcm-chunk-write', path);
		if (syncWriter) return syncPcmWriter(path, syncWriter, metadata, invalidate, () => this.deletePath(path));
		return (await import('./opfs-async-repository.ts')).openAsyncPcmWriter(directory, path, metadata, invalidate);
	}

	async *readPcmContainerChunks(
		source: StorageRecord,
		decode: DecodeChunk,
		{ priority = 'foreground', signal, select }: {
			readonly priority?: string; readonly signal?: AbortSignal; readonly select?: PcmChunkSelection;
		} = {},
	): AsyncGenerator<PcmChunk> {
		throwIfAborted(signal);
		const file = await this.#sourceFile(source, signal);
		const index = await this.#containerIndex(source, file, signal);
		throwIfAborted(signal);
		const geometry = sourceWithContainerGeometry(source, index);
		for (const entry of index.entries) {
			throwIfAborted(signal);
			const selected = select && await select(entry.index, entry.frames);
			const chunk = selected ?? await decode(
				containerRecord(entry, await readPcmContainerPayload(file, entry, { signal })), geometry, signal, priority,
			);
			throwIfAborted(signal);
			yield chunk;
		}
	}

	async readPcmContainerChunk(
		source: StorageRecord,
		chunkIndex: number,
		decode: DecodeChunk,
		signal?: AbortSignal,
		priority = 'foreground',
	): Promise<PcmChunk> {
		assertOpfsPcmChunkIndex(chunkIndex);
		const file = await this.#sourceFile(source, signal);
		const index = await this.#containerIndex(source, file, signal);
		const entry = index.entries[chunkIndex];
		if (!entry) throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
		const payload = await readPcmContainerPayload(file, entry, { signal });
		const chunk = await decode(containerRecord(entry, payload), sourceWithContainerGeometry(source, index), signal, priority);
		throwIfAborted(signal);
		return chunk;
	}

	async openPcmContainerReadView(source: StorageRecord, decode: DecodeChunk, signal?: AbortSignal): Promise<OpfsPcmReadView | null> {
		throwIfAborted(signal);
		const directory = await this.directory();
		throwIfAborted(signal);
		if (!directory || !source.path) return null;
		const file = await this.#sync.readable(directory, 'canonical-pcm-chunk-read', source.path, signal);
		throwIfAborted(signal);
		if (!file) return null;
		const index = await this.#containerIndex(source, file, signal);
		throwIfAborted(signal);
		return createOpfsPcmReadView(file, index, sourceWithContainerGeometry(source, index), decode);
	}

	async *readLegacyChunks(source: StorageRecord, options: LegacyOpfsPcmReadOptions = {}): AsyncGenerator<PcmChunk> {
		throwIfAborted(options.signal);
		const { readLegacyOpfsPcmChunks } = await import('./opfs-legacy-pcm-reader.ts');
		yield* readLegacyOpfsPcmChunks(() => this.#sourceFile(source, options.signal), source, options);
	}

	async readLegacyChunk(source: StorageRecord, chunkIndex: number, signal?: AbortSignal): Promise<PcmChunk> {
		throwIfAborted(signal);
		const { readLegacyOpfsPcmChunk } = await import('./opfs-legacy-pcm-reader.ts');
		return readLegacyOpfsPcmChunk(() => this.#sourceFile(source, signal), source, chunkIndex, signal);
	}

	async cleanupOrphans(
		retainedPaths: ReadonlySet<string>, cutoff: number,
		isCurrentlyRetained?: (path: string) => Promise<boolean>,
	): Promise<void> {
		if (!Number.isFinite(cutoff)) return;
		const directory = await this.directory();
		if (!directory?.entries) return;
		for await (const [name, handle] of directory.entries()) {
			if (retainedPaths.has(name) || handle.kind !== 'file') continue;
			if (await isCurrentlyRetained?.(name)) continue;
			try {
				const removed = await this.#sync.removeBefore(directory, name, cutoff)
					?? await (await import('./opfs-async-repository.ts')).removeAsyncOpfsPath(directory, name, { modifiedBefore: cutoff });
				if (removed) this.#indexCache.invalidate(name);
			} catch { /* Busy or inaccessible files can be revisited by a later sweep. */ }
		}
	}

	clearCache(): void {
		this.#indexCache.clear();
	}

	close(): void {
		this.#indexCache.clear();
		this.#sync.close();
	}

	async #containerIndex(source: StorageRecord, file: BlobLike, signal?: AbortSignal): Promise<OpfsPcmContainerIndex> {
		throwIfAborted(signal);
		const path = source.path;
		if (!path) throw new Error('The requested local audio source is missing.');
		const index = await this.#indexCache.get(path, source.sourceToken, file);
		throwIfAborted(signal);
		assertContainerGeometry(index, source);
		return index;
	}

	async #sourceFile(source: StorageRecord, signal?: AbortSignal): Promise<BlobLike> {
		throwIfAborted(signal);
		const directory = await this.directory();
		throwIfAborted(signal);
		if (!directory) throw new Error('Origin-private audio storage is unavailable.');
		if (!source.path) throw new Error('The requested local audio source is missing.');
		try {
			const readable = await this.#sync.readable(
				directory, 'canonical-pcm-chunk-read', source.path, signal,
			);
			throwIfAborted(signal);
			if (readable) return readable;
			const handle = await directory.getFileHandle(source.path);
			throwIfAborted(signal);
			const file = await handle.getFile();
			throwIfAborted(signal);
			return file;
		} catch (error) {
			throwIfAborted(signal);
			if (error instanceof Error && error.name === 'NotFoundError') throw new Error('The requested local audio source is missing.', { cause: error });
			throw error;
		}
	}
}

function sourceWithContainerGeometry(source: StorageRecord, index: OpfsPcmContainerIndex): StorageRecord {
	if (source.channelCount != null && source.sampleRate != null) return source;
	return { ...source, channelCount: source.channelCount ?? index.channelCount, sampleRate: source.sampleRate ?? index.sampleRate };
}

function assertContainerGeometry(index: OpfsPcmContainerIndex, source: StorageRecord): void {
	assertContainerField(index.channelCount, source.channelCount, 'channel count');
	assertContainerField(index.sampleRate, source.sampleRate, 'sample rate');
	assertContainerField(index.chunkFrames, source.chunkFrames, 'chunk size');
	assertContainerField(index.chunkCount, source.chunkCount, 'chunk count');
	assertContainerField(index.frameCount, source.frameCount ?? source.frameLength, 'frame count');
}

function assertContainerField(actual: number, expected: unknown, field: string): void {
	if (expected != null && actual !== Number(expected)) {
		throw new PcmStorageCorruptionError(`PCM container ${field} does not match source metadata.`, 'PCM_CONTAINER_GEOMETRY');
	}
}

function createId(prefix: string): string {
	if (globalThis.crypto?.randomUUID) return `${prefix}-${globalThis.crypto.randomUUID()}`;
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function unavailable(cause?: unknown): Error {
	return new Error('Origin-private media storage is unavailable.', { cause });
}
