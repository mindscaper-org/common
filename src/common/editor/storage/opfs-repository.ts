/* SPDX-License-Identifier: AGPL-3.0-only */

import { MediaAssetCleanupError } from './media-asset-cleanup-error.ts';
import { inspectOpfsBinaryRecord, type OpfsBinaryInspection } from './opfs-binary-inspection.ts';
import type { OpfsBlobWritePlan } from './opfs-blob-write-plan.ts';
import { hasOpfsErrorName, isOpfsOwnershipConflict, normalizeOpfsWorkerPath } from './opfs-sync-worker-protocol.ts';

import { readVideoDerivativeBytePayload } from './video-derivative-payload.ts';
import {
	PCM_CONTAINER_EXTENSION,
	parsePcmContainerIndex,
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
import { OpfsSyncRepositoryBridge, sharedReadable } from './opfs-sync-repository-bridge.ts';
import type { OpfsSyncStoragePort } from './opfs-sync-worker-client.ts';
import type { OpfsSyncOperationId } from './opfs-sync-worker-protocol.ts';
import { syncBinaryWriter, syncPcmWriter } from './opfs-sync-writer-adapters.ts';
import { containerRecord, createOpfsPcmReadView, type OpfsPcmReadView } from './opfs-pcm-read-view.ts';
import { assertSourcePcmChunkFrames } from './pcm-chunk-geometry.ts';

export const DEFAULT_OPFS_DIRECTORY_NAME = 'audio-editor-sources';
const throwIfAborted = createAbortGuard('Audio storage was cancelled.');

interface PcmIndexEntry {
	readonly index: number;
	readonly frames: number;
	readonly codec: number;
	readonly pcmCrc32: number;
	readonly length: number;
}

interface PcmContainerIndex {
	readonly entries: readonly PcmIndexEntry[];
	readonly channelCount: number;
	readonly sampleRate: number;
	readonly chunkFrames: number;
	readonly chunkCount: number;
	readonly frameCount: number;
}

interface CachedPcmContainerIndex {
	readonly sourceToken: unknown;
	readonly fileSize: number;
	readonly index: Promise<PcmContainerIndex>;
}

interface PcmChunk {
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
	#directoryPromise: Promise<FileSystemDirectoryHandle | null> | null = null;
	readonly #indexCache = new Map<string, CachedPcmContainerIndex>();
	readonly #sync: OpfsSyncRepositoryBridge;

	constructor(options: OpfsRepositoryOptions) {
		this.#options = options;
		this.#sync = new OpfsSyncRepositoryBridge({
			client: options.syncWorkerClient,
			workerName: options.opfsWorkerName,
		});
	}

	async directory(): Promise<FileSystemDirectoryHandle | null> {
		if (!this.#options.preferOpfs) return null;
		if (!this.#directoryPromise) {
			this.#directoryPromise = (async () => {
				try {
					const root = this.#options.opfsRoot || await this.#options.storageManager?.getDirectory?.();
					if (!root?.getDirectoryHandle) return null;
					return root.getDirectoryHandle(
						this.#options.opfsDirectoryName ?? DEFAULT_OPFS_DIRECTORY_NAME,
						{ create: true },
					);
				} catch {
					return null;
				}
			})();
		}
		return this.#directoryPromise;
	}

	async binaryFileSnapshot(path: string, signal?: AbortSignal): Promise<File | null> {
		const directory = await this.directory();
		throwIfAborted(signal);
		if (!directory) throw new Error('Origin-private media storage is unavailable.');
		try {
			const file = await (await directory.getFileHandle(path)).getFile();
			throwIfAborted(signal);
			return file;
		} catch (error) {
			throwIfAborted(signal);
			if (hasOpfsErrorName(error, 'NotFoundError')) return null;
			throw error;
		}
	}

	async loadBinaryRecord(
		record: StorageRecord,
		missingMessage: string,
		operationId: OpfsSyncOperationId = 'media-asset-chunk-read',
	): Promise<BlobLike> {
		const bytes = readVideoDerivativeBytePayload(record);
		if (bytes) return bytes;
		if (record.storage !== 'opfs') {
			if (!record.blob) throw new Error(missingMessage);
			return blobWithMimeType(record.blob as BlobLike, record.mimeType);
		}
		const directory = await this.directory();
		try {
			const snapshot = record.path && directory
				? await this.#sync.snapshot(directory, operationId, record.path)
				: null;
			if (snapshot) return blobWithMimeType(snapshot, record.mimeType);
			const handle = record.path ? await directory?.getFileHandle(record.path) : null;
			if (!handle) throw new Error(missingMessage);
			return blobWithMimeType(await handle.getFile(), record.mimeType);
		} catch {
			throw new Error(missingMessage);
		}
	}

	inspectBinaryRecord(record: StorageRecord, options: Readonly<{ signal?: AbortSignal }> = {}): Promise<OpfsBinaryInspection> {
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
		this.#indexCache.delete(path);
		const directory = await this.directory();
		try {
			if (!directory || await this.#sync.remove(directory, path)) return;
			await (await import('./opfs-async-repository.ts')).removeAsyncOpfsPath(directory, path);
		} catch { /* Missing and orphaned files are harmless. */ }
	}

	/** Delete a durably referenced path, reconciling acknowledgement loss and surfacing retained bodies. */
	async deletePathExact(pathValue: string): Promise<void> {
		const path = normalizeOpfsWorkerPath(pathValue);
		this.#indexCache.delete(path);
		const { deleteOpfsBlobPathExact } = await import('./opfs-blob-write-plan.ts');
		await deleteOpfsBlobPathExact(await this.directory(), this.#sync, path);
	}

	invalidate(path: string | null | undefined): void {
		if (path) this.#indexCache.delete(path);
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
		throwIfAborted(signal);
		const index = await this.#containerIndex(source, file);
		throwIfAborted(signal);
		for (const entry of index.entries) {
			throwIfAborted(signal);
			const selected = select && await select(entry.index, entry.frames);
			const chunk = selected ?? await decode(
				containerRecord(entry, await readPcmContainerPayload(file, entry, { signal })), source, signal, priority,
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
		const file = await this.#sourceFile(source, signal);
		const index = await this.#containerIndex(source, file);
		const entry = index.entries[chunkIndex];
		if (!entry) throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
		const payload = await readPcmContainerPayload(file, entry, { signal });
		return decode(containerRecord(entry, payload), source, signal, priority);
	}

	async openPcmContainerReadView(source: StorageRecord, decode: DecodeChunk, signal?: AbortSignal): Promise<OpfsPcmReadView | null> {
		const directory = await this.directory();
		if (!directory || !source.path) return null;
		const file = await this.#sync.readable(directory, 'canonical-pcm-chunk-read', source.path, signal);
		if (!file) return null;
		return createOpfsPcmReadView(file, await this.#containerIndex(source, file), source, decode);
	}

	async *readLegacyChunks(
		source: StorageRecord,
		{ signal, select, firstIndex = 0 }: {
			readonly signal?: AbortSignal; readonly select?: PcmChunkSelection; readonly firstIndex?: number;
		} = {},
	): AsyncGenerator<PcmChunk> {
		throwIfAborted(signal);
		const file = await this.#sourceFile(source, signal);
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
			if (Number.isSafeInteger(expectedChannels) && expectedChannels > 0 && channelCount !== expectedChannels) {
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

	async readLegacyChunk(source: StorageRecord, chunkIndex: number, signal?: AbortSignal): Promise<PcmChunk> {
		if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
		throwIfAborted(signal);
		const chunkFrames = nonNegativeInteger(source.chunkFrames, 0);
		const channelCount = nonNegativeInteger(source.channelCount, 0);
		if (!chunkFrames || !channelCount) {
			for await (const chunk of this.readLegacyChunks(source, { signal, firstIndex: chunkIndex })) return chunk;
			throw new RangeError(`Source storage chunk ${chunkIndex} does not exist.`);
		}
		const file = await this.#sourceFile(source, signal);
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
				if (removed) this.#indexCache.delete(name);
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

	async #containerIndex(source: StorageRecord, file: BlobLike): Promise<PcmContainerIndex> {
		const path = source.path;
		if (!path) throw new Error('The requested local audio source is missing.');
		let cached = this.#indexCache.get(path);
		if (!cached || cached.sourceToken !== source.sourceToken || cached.fileSize !== file.size) {
			const index = parsePcmContainerIndex(sharedReadable(file));
			cached = { sourceToken: source.sourceToken, fileSize: file.size, index };
			this.#indexCache.set(path, cached);
			void index.catch(() => {
				if (this.#indexCache.get(path)?.index === index) this.#indexCache.delete(path);
			});
		}
		const index = await cached.index;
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

function assertContainerGeometry(index: PcmContainerIndex, source: StorageRecord): void {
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

function createId(prefix: string): string {
	if (globalThis.crypto?.randomUUID) return `${prefix}-${globalThis.crypto.randomUUID()}`;
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function nonNegativeInteger(value: unknown, fallback: number): number {
	return Number.isFinite(value) && Number(value) >= 0 ? Math.floor(Number(value)) : fallback;
}
