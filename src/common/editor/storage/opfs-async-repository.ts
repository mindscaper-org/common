/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { copyUint8ArrayToArrayBuffer } from './binary-copy.ts';
import { MediaAssetCleanupError } from './media-asset-cleanup-error.ts';
import type { StorageRecord } from './media-records.ts';
import { acquireOpfsMutation, resolveOpfsMutationScope } from './opfs-mutation-lock.ts';
import { createOpfsPcmWriterLifecycle, type OpfsPcmWriter } from './opfs-pcm-writer-lifecycle.ts';
import type { OpfsBinaryWriter } from './opfs-repository.ts';
import { isOpfsOwnershipConflict, normalizeOpfsWorkerPath } from './opfs-sync-worker-protocol.ts';

const throwIfAborted = createAbortGuard('Audio storage was cancelled.');
const scopeByDirectory = new WeakMap<FileSystemDirectoryHandle, Promise<readonly string[] | null>>();
const nativeExceptionName = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')!.get!;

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

export async function removeAsyncOpfsPath(directory: FileSystemDirectoryHandle, path: string, exact = false): Promise<void> {
	const release = await claim(directory, path);
	try { await removePath(directory, path, exact); }
	finally { await release?.(); }
}

async function removePath(directory: FileSystemDirectoryHandle, path: string, exact: boolean): Promise<void> {
	const remove = () => directory.removeEntry(path);
	if (exact) return verifyOpfsRemoval(directory, path, remove);
	try { await remove(); }
	catch (error) { if (!nativeNotFound(error)) throw error; }
}

/** Verify absence inside the mutation lock when the backend permits it. */
export async function verifyOpfsRemoval(
	directory: FileSystemDirectoryHandle, path: string, remove: () => Promise<unknown>,
): Promise<void> {
	let removal: { error: unknown } | undefined;
	try { await remove(); }
	catch (error) { removal = { error }; }
	try { await directory.getFileHandle(path); }
	catch (error) {
		if (nativeNotFound(error)) return;
		if (removal) throw new AggregateError(
			[removal.error, error], 'Exact OPFS deletion could not verify its result.', { cause: error },
		);
		throw error;
	}
	if (removal) throw removal.error;
	throw new Error('Exact OPFS deletion left its referenced path present.');
}

function nativeNotFound(error: unknown): boolean {
	try { return Reflect.apply(nativeExceptionName, error, []) === 'NotFoundError'; }
	catch { return false; }
}

export async function openAsyncOpfsWriter(
	directory: FileSystemDirectoryHandle,
	path: string,
	{ signal, exact = false, cleanFailedOpen = true, failOnOpenError = false, reportAbortError = false }: Readonly<{
		signal?: AbortSignal; exact?: boolean; cleanFailedOpen?: boolean; failOnOpenError?: boolean; reportAbortError?: boolean;
	}> = {},
): Promise<{
	write(input: FileSystemWriteChunkType): Promise<void>;
	close(signal?: AbortSignal): Promise<void>;
	abort(): Promise<void>;
} | null> {
	const release = await claim(directory, path);
	let touched = false;
	let stream: FileSystemWritableFileStream | undefined;
	try {
		throwIfAborted(signal);
		touched = true;
		const handle = await directory.getFileHandle(path, { create: true });
		throwIfAborted(signal);
		stream = await handle.createWritable();
		throwIfAborted(signal);
	} catch (error) {
		try {
			if (cleanFailedOpen && touched && (stream || !isOpfsOwnershipConflict(error))) {
				await abortAndRemove(stream, directory, path, exact).catch((cleanup: unknown) => {
					throw new MediaAssetCleanupError([error, cleanup], 'OPFS writer creation and staged-file removal both failed.');
				});
			}
			throwIfAborted(signal);
			if (failOnOpenError || isOpfsOwnershipConflict(error)) throw error;
			return null;
		} finally { await release?.(); }
	}
	const writable = stream;
	let closing: Promise<void> | undefined;
	let physicallyClosed = false, handedOff = false;
	let aborting: Promise<void> | undefined;
	return {
		async write(input) {
			if (closing || aborting) throw new Error('The OPFS media writer is closed.');
			await writable.write(input);
		},
		close(closeSignal) {
			if (aborting) return Promise.reject(new Error('The OPFS media writer is closed.'));
			return closing ??= Promise.resolve().then(async () => {
				throwIfAborted(closeSignal);
				await writable.close();
				physicallyClosed = true;
				throwIfAborted(closeSignal);
				handedOff = true;
				await release?.();
			});
		},
		abort() {
			return aborting ??= Promise.resolve().then(async () => {
				await closing?.catch(() => undefined);
				if (handedOff) return removeAsyncOpfsPath(directory, path, exact);
				try {
					const abortError = await abortAndRemove(physicallyClosed ? undefined : writable, directory, path, exact);
					if (reportAbortError && abortError) throw abortError.error;
				} finally { await release?.(); }
			});
		},
	};
}

async function abortAndRemove(
	stream: FileSystemWritableFileStream | undefined, directory: FileSystemDirectoryHandle, path: string, exact: boolean,
): Promise<{ error: unknown } | undefined> {
	let abort: { error: unknown } | undefined;
	try {
		if (stream) await (typeof stream.abort === 'function' ? stream.abort() : stream.close());
	} catch (error) { abort = { error }; }
	try { await removePath(directory, path, exact); }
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
		const writer = await openAsyncOpfsWriter(directory, path, { cleanFailedOpen: false, reportAbortError: true });
		if (!writer) return null;
		let reclaimed: Promise<void> | undefined;
		const abort = () => reclaimed ??= writer.abort();
		return createOpfsPcmWriterLifecycle({
			path, metadata, writable: { ...writer, abort }, closeEmpty: writer.close, abortOpen: abort, abortRemovesPath: true,
			invalidate, remove: () => reclaimed ?? removeAsyncOpfsPath(directory, path).catch(() => undefined),
		});
	} catch {
		return null;
	}
}
