/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { copyUint8ArrayToArrayBuffer } from './binary-copy.ts';
import { MediaAssetCleanupError } from './media-asset-cleanup-error.ts';
import type { StorageRecord } from './media-records.ts';
import {
	commitOpfsFileWrite, fileForOpfsWrite, removeOpfsFile, retainOpfsRollbackReceipt, type OpfsFileRemoval,
} from './opfs-file-mutation.ts';
import { acquireOpfsMutation, resolveOpfsMutationScope } from './opfs-mutation-lock.ts';
import { createOpfsPcmWriterLifecycle, type OpfsPcmWriter } from './opfs-pcm-writer-lifecycle.ts';
import type { OpfsBinaryWriter } from './opfs-repository.ts';
import { normalizeOpfsWorkerPath, opfsNativeExceptionName } from './opfs-sync-worker-protocol.ts';

const throwIfAborted = createAbortGuard('Audio storage was cancelled.');
const scopeByDirectory = new WeakMap<FileSystemDirectoryHandle, Promise<readonly string[] | null>>();

function mutationScope(directory: FileSystemDirectoryHandle): Promise<readonly string[] | null> {
	let scope = scopeByDirectory.get(directory);
	if (!scope) {
		scope = (async () => {
			const root = await globalThis.navigator?.storage?.getDirectory?.();
			return typeof root?.resolve === 'function' ? resolveOpfsMutationScope(directory, root) : null;
		})().catch((error: unknown) => { scopeByDirectory.delete(directory); throw error; });
		scopeByDirectory.set(directory, scope);
	}
	return scope;
}

async function claim(directory: FileSystemDirectoryHandle, path: string): Promise<(() => Promise<void>) | undefined> {
	const locks = globalThis.navigator?.locks;
	if (!locks) return undefined;
	const scope = await mutationScope(directory);
	return scope ? acquireOpfsMutation(locks, scope, normalizeOpfsWorkerPath(path)) : undefined;
}

export async function removeAsyncOpfsPath(
	directory: FileSystemDirectoryHandle, path: string, options: OpfsFileRemoval = {},
): Promise<boolean> {
	const release = await claim(directory, path);
	try { return await removeOpfsFile(directory, path, { ...options, acceptSuperseded: true }); }
	finally { await release?.(); }
}

export async function openAsyncOpfsWriter(
	directory: FileSystemDirectoryHandle,
	path: string,
	{ signal, exact = false, failOnOpenError = false, reportAbortError = false }: Readonly<{
		signal?: AbortSignal; exact?: boolean; failOnOpenError?: boolean; reportAbortError?: boolean;
	}> = {},
): Promise<{
	write(input: FileSystemWriteChunkType): Promise<void>;
	close(signal?: AbortSignal): Promise<void>;
	abort(): Promise<void>;
} | null> {
	const release = await claim(directory, path);
	let creating = false;
	const remove = () => removeOpfsFile(directory, path, { exact });
	let stream: FileSystemWritableFileStream | undefined;
	try {
		throwIfAborted(signal);
		const handle = await fileForOpfsWrite(directory, path, () => {
			throwIfAborted(signal);
			creating = true;
		});
		throwIfAborted(signal);
		stream = await handle.createWritable();
		throwIfAborted(signal);
	} catch (error) {
		try {
			const ownershipConflict = opfsNativeExceptionName(error) === 'NoModificationAllowedError';
			const removeFailedOpen = creating && (stream || !ownershipConflict);
			try {
				const abortError = await discardWritable(stream, removeFailedOpen ? remove : undefined);
				if (!removeFailedOpen && abortError) throw abortError.error;
			} catch (cleanup) {
				throw new MediaAssetCleanupError([error, cleanup], 'OPFS writer creation and staged-file removal both failed.');
			}
			throwIfAborted(signal);
			if (failOnOpenError || ownershipConflict) throw error;
			return null;
		} finally { await release?.(); }
	}
	const writable = stream;
	const generation = crypto.randomUUID();
	let closing: Promise<void> | undefined;
	let physicallyClosed = false, handedOff = false;
	let abortStarted = false, streamReleased = false, pathReclaimed = false;
	let aborting: Promise<void> | undefined;
	return {
		async write(input) {
			if (closing || abortStarted) throw new Error('The OPFS media writer is closed.');
			await writable.write(input);
		},
		close(closeSignal) {
			if (abortStarted) return Promise.reject(new Error('The OPFS media writer is closed.'));
			return closing ??= Promise.resolve().then(async () => {
				throwIfAborted(closeSignal);
				await commitOpfsFileWrite(directory, path, generation, creating,
					() => throwIfAborted(closeSignal), () => writable.close());
				physicallyClosed = true;
				throwIfAborted(closeSignal);
				handedOff = true;
				await release?.();
			});
		},
		abort() {
			if (aborting) return aborting;
			const retry = abortStarted;
			abortStarted = true;
			return aborting = Promise.resolve().then(() => rollback(retry)).catch((error: unknown) => {
				aborting = undefined;
				throw error;
			});
		},
	};

	async function rollback(retry: boolean): Promise<void> {
		await closing?.catch(() => undefined);
		if (handedOff) {
			await removeAsyncOpfsPath(directory, path, { exact, generation });
			return;
		}
		if (pathReclaimed) return;
		const releaseAttempt = retry ? await claim(directory, path) : release;
		try {
			const ownsPath = creating || physicallyClosed;
			let streamFailure: { readonly error: unknown } | undefined;
			if (!physicallyClosed && !streamReleased) {
				try {
					await abandonWritable(writable, ownsPath);
					streamReleased = true;
				} catch (error) { streamFailure = { error }; }
			}
			if (ownsPath) {
				try {
					await reclaimPath(retry);
					pathReclaimed = true;
				} catch (error) {
					if (streamFailure) throw new MediaAssetCleanupError(
						[streamFailure.error, error], 'OPFS writer abort and staged-file removal both failed.',
					);
					throw error;
				}
			}
			if (streamFailure && (reportAbortError || !ownsPath)) throw streamFailure.error;
		} finally { await releaseAttempt?.(); }
	}

	async function reclaimPath(retry: boolean): Promise<void> {
		try {
			await removeOpfsFile(directory, path, {
				exact, generation: retry || physicallyClosed ? generation : undefined, acceptSuperseded: retry,
			});
		} catch (error) {
			if (!retry && creating && !physicallyClosed) {
				try { await retainOpfsRollbackReceipt(directory, path, generation); }
				catch (receiptError) {
					throw new MediaAssetCleanupError([error, receiptError], 'The failed OPFS rollback could not retain its write receipt.');
				}
			}
			throw error;
		}
	}
}

async function abandonWritable(stream: FileSystemWritableFileStream, mayClose: boolean): Promise<void> {
	if (typeof stream.abort === 'function') await stream.abort();
	else if (mayClose) await stream.close();
	else throw new Error('OPFS cannot abandon a replacement without its writable abort.');
}

async function discardWritable(
	stream: FileSystemWritableFileStream | undefined, remove: (() => Promise<unknown>) | undefined,
): Promise<{ error: unknown } | undefined> {
	let abort: { error: unknown } | undefined;
	try {
		if (stream) await abandonWritable(stream, Boolean(remove));
	} catch (error) { abort = { error }; }
	try { await remove?.(); }
	catch (error) {
		if (abort) throw new MediaAssetCleanupError([abort.error, error], 'OPFS writer abort and staged-file removal both failed.');
		throw error;
	}
	return abort;
}

export async function openAsyncBinaryWriter(
	directory: FileSystemDirectoryHandle, path: string, signal?: AbortSignal, exact = false,
): Promise<OpfsBinaryWriter | null> {
	const writer = await openAsyncOpfsWriter(directory, path, { signal, exact });
	if (!writer) return null;
	return {
		path,
		async write(bytes, options = {}) {
			throwIfAborted(options.signal ?? signal);
			await writer.write(copyUint8ArrayToArrayBuffer(bytes));
			throwIfAborted(options.signal ?? signal);
		},
		async close(options = {}) {
			await writer.close(options.signal ?? signal);
			throwIfAborted(options.signal ?? signal);
		},
		abort: writer.abort,
	};
}

export async function openAsyncPcmWriter(
	directory: FileSystemDirectoryHandle, path: string, metadata: StorageRecord, invalidate: () => void,
): Promise<OpfsPcmWriter | null> {
	try {
		const writer = await openAsyncOpfsWriter(directory, path, { reportAbortError: true });
		if (!writer) return null;
		return createOpfsPcmWriterLifecycle({
			path, metadata, writable: writer, abortOpen: writer.abort, abortRemovesPath: true,
			invalidate, remove: writer.abort,
		});
	} catch (error) {
		if (MediaAssetCleanupError.is(error)) throw error;
		return null;
	}
}
