/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAbortGuard } from '../../foundation/abort-error.ts';
import { opfsNativeExceptionName } from './opfs-sync-worker-protocol.ts';

const throwIfAborted = createAbortGuard('Binary storage inspection was cancelled.');

export function opfsInspectionUnavailable(): Error { return new Error('The binary OPFS inspection backend is unavailable.'); }

/** Keep the native operation owned until it settles, even when cancellation arrives meanwhile. */
export async function awaitOpfsRead<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	throwIfAborted(signal);
	try {
		const value = await operation();
		throwIfAborted(signal);
		return value;
	} catch (error) {
		throwIfAborted(signal);
		throw error;
	}
}

export async function readExistingOpfsEntry<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T | null> {
	try {
		const entry = await awaitOpfsRead(operation, signal);
		if (entry === null || entry === undefined) throw opfsInspectionUnavailable();
		return entry;
	}
	catch (error) {
		throwIfAborted(signal);
		if (opfsNativeExceptionName(error) === 'NotFoundError') return null;
		throw error;
	}
}

export async function readExistingOpfsFile(
	directory: FileSystemDirectoryHandle, path: string, signal?: AbortSignal,
): Promise<File | null> {
	if (typeof directory.getFileHandle !== 'function') throw opfsInspectionUnavailable();
	const handle = await readExistingOpfsEntry(() => directory.getFileHandle(path, { create: false }), signal);
	if (handle === null) return null;
	if (typeof handle?.getFile !== 'function') throw opfsInspectionUnavailable();
	return readExistingOpfsEntry(() => handle.getFile(), signal);
}
