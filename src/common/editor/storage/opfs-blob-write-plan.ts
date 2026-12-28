/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import type { BlobLike } from './media-records.ts';
import type { OpfsSyncRepositoryBridge } from './opfs-sync-repository-bridge.ts';
import { verifyOpfsRemoval } from './opfs-file-mutation.ts';
import { MediaAssetCleanupError } from './media-asset-cleanup-error.ts';
import type { OpfsSyncWriter } from './opfs-sync-worker-client.ts';
import { syncBinaryWriter } from './opfs-sync-writer-adapters.ts';
import { hasOpfsErrorName, isOpfsOwnershipConflict, normalizeOpfsWorkerPath, type OpfsSyncOperationId } from './opfs-sync-worker-protocol.ts';

const throwIfAborted = createAbortGuard('Audio storage was cancelled.');

/** Path identity exists before any file creation; the caller owns durable cleanup. */
export interface OpfsBlobWritePlan {
	readonly path: string;
	readonly directory: FileSystemDirectoryHandle;
	write(blob: BlobLike): Promise<void>;
	/** The caller owns these bytes until the write settles. */
	writeBytes(bytes: ArrayBuffer): Promise<void>;
	discard(): Promise<void>;
}

export function createOpfsBlobWritePlan(
	directory: FileSystemDirectoryHandle,
	prefix: string,
	bridge: OpfsSyncRepositoryBridge,
	{ signal, operationId = 'media-asset-chunk-write', exactCleanup = true }: Readonly<{
		signal?: AbortSignal; operationId?: OpfsSyncOperationId; exactCleanup?: boolean;
	}> = {},
): OpfsBlobWritePlan {
	const stem = String(prefix || 'media').replace(/[^a-z0-9._-]+/giu, '-').slice(0, 80);
	const random = globalThis.crypto?.randomUUID?.()
		?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
	const path = normalizeOpfsWorkerPath(`${stem}-asset-${random.replace(/[^a-z0-9._-]+/giu, '-')}.blob`);
	let writing: Promise<void> | undefined;
	let discard: (() => Promise<void>) | undefined;
	let discarding: Promise<void> | undefined;
	let discardStarted = false;
	const remove = async () => {
		if (exactCleanup) return deleteOpfsBlobPathExact(directory, bridge, path);
		if (!await bridge.remove(directory, path)) {
			await (await import('./opfs-async-repository.ts')).removeAsyncOpfsPath(directory, path);
		}
	};
	return Object.freeze({
		path,
		directory,
		discard: () => {
			discardStarted = true;
			return discarding ??= Promise.resolve().then(async () => {
				await writing?.catch(() => undefined);
				await discard?.();
			}).catch((error: unknown) => { discarding = undefined; throw error; });
		},
		write: startWrite,
		writeBytes: startWrite,
	});

	function startWrite(body: BlobLike | ArrayBuffer): Promise<void> {
		if (writing || discardStarted) return Promise.reject(new Error('An OPFS Blob write plan can only be used once.'));
		return writing = Promise.resolve().then(() => write(body));
	}

	async function write(body: BlobLike | ArrayBuffer): Promise<void> {
		throwIfAborted(signal);
		if (await bridge.available(directory)) {
			throwIfAborted(signal);
			try {
				const stageAbort = (writer: OpfsSyncWriter) => {
					discard = syncBinaryWriter(path, writer, remove, signal).abort;
					return discard;
				};
				const written = body instanceof ArrayBuffer
					? await bridge.writeBytes(directory, operationId, path, body, signal, stageAbort)
					: await bridge.writeBlob(directory, operationId, path, body, signal, stageAbort);
				if (!written) throw new Error('The admitted OPFS worker Blob write did not complete.');
			} catch (error) {
				if (MediaAssetCleanupError.is(error)) discard ??= () => Promise.reject(error);
				else if (!bridge.ownsFailedOpenCleanup && !isOpfsOwnershipConflict(error)) discard ??= remove;
				throw error;
			}
		} else {
			const { openAsyncOpfsWriter } = await import('./opfs-async-repository.ts');
			try {
				const writer = await openAsyncOpfsWriter(directory, path, { signal, exact: exactCleanup, failOnOpenError: true });
				if (!writer) throw new Error('The asynchronous OPFS Blob writer was unavailable.');
				discard = writer.abort;
				throwIfAborted(signal);
				await writer.write(body as Blob | ArrayBuffer);
				await writer.close(signal);
			} catch (error) {
				if (MediaAssetCleanupError.is(error)) discard ??= () => Promise.reject(error);
				throw error;
			}
		}
		throwIfAborted(signal);
	}
}

/** An arbitrary error named NotFoundError cannot certify physical absence. */
export async function deleteOpfsBlobPathExact(
	directory: FileSystemDirectoryHandle | null,
	bridge: OpfsSyncRepositoryBridge,
	pathValue: string,
): Promise<void> {
	const path = normalizeOpfsWorkerPath(pathValue);
	if (path !== path.trim() || path.split('').some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
		throw new TypeError('An exact OPFS deletion requires a valid path.');
	}
	if (!directory) return; // The noncreating lookup confirmed that the namespace is absent.
	if (!directory.getFileHandle || !directory.removeEntry) {
		throw new Error('The exact OPFS deletion backend is unavailable.');
	}
	const result = await bridge.removeExact(directory, path);
	if (result === 'verified') return;
	if (result === 'unavailable') {
		await (await import('./opfs-async-repository.ts')).removeAsyncOpfsPath(directory, path, { exact: true });
		return;
	}
	if (isOpfsOwnershipConflict(result.error) || hasOpfsErrorName(result.error, 'TypeMismatchError')) throw result.error;
	await verifyOpfsRemoval(directory, path, () => Object.hasOwn(result, 'error')
		? Promise.reject(result.error) : Promise.resolve());
}
