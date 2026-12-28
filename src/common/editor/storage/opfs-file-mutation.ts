/* SPDX-License-Identifier: AGPL-3.0-only */

import { OPFS_WRITE_RECEIPT_DIRECTORY, opfsNativeExceptionName } from './opfs-sync-worker-protocol.ts';

/** Call inside the mutation owner so failed creation only reclaims a new file. */
export async function fileForOpfsWrite(
	directory: FileSystemDirectoryHandle, path: string, beforeCreate: () => void,
): Promise<FileSystemFileHandle> {
	try { return await directory.getFileHandle(path); }
	catch (error) {
		if (opfsNativeExceptionName(error) !== 'NotFoundError') throw error;
	}
	beforeCreate();
	return directory.getFileHandle(path, { create: true });
}

const localReceipts = new WeakMap<FileSystemDirectoryHandle, Map<string, string>>();

async function receiptDirectory(
	directory: FileSystemDirectoryHandle, create: boolean,
): Promise<FileSystemDirectoryHandle | null | undefined> {
	if (typeof directory.getDirectoryHandle !== 'function') return null;
	try {
		const receipts = await directory.getDirectoryHandle(OPFS_WRITE_RECEIPT_DIRECTORY, { create });
		// In-process filesystem ports may expose only one directory.
		return receipts === directory ? null : receipts;
	} catch (error) {
		if (!create && opfsNativeExceptionName(error) === 'NotFoundError') return undefined;
		throw error;
	}
}

/** Install the receipt before the irreversible body operation. */
export async function commitOpfsFileWrite(
	directory: FileSystemDirectoryHandle, path: string, generation: string, creating: boolean,
	check: () => void, commit: () => void | Promise<void>,
): Promise<void> {
	const previous = creating ? undefined : await currentReceipt(directory, path);
	check();
	try {
		await storeOpfsWriteReceipt(directory, path, generation);
		check();
	} catch (error) {
		if (!creating) {
			try {
				if (previous === undefined) await clearOpfsWriteReceipt(directory, path);
				else await storeOpfsWriteReceipt(directory, path, previous);
			} catch (cleanup) {
				throw new AggregateError([error, cleanup], 'The previous OPFS write receipt could not be restored.', { cause: cleanup });
			}
		}
		throw error;
	}
	await commit();
}

/** Bind a failed rollback of a newly created path before releasing the mutation owner. */
export async function retainOpfsRollbackReceipt(
	directory: FileSystemDirectoryHandle, path: string, generation: string,
): Promise<void> {
	const current = await currentReceipt(directory, path);
	if (current !== undefined && current !== generation) {
		throw new DOMException('The OPFS writer no longer owns the staged path.', 'NoModificationAllowedError');
	}
	if (current === undefined) await storeOpfsWriteReceipt(directory, path, generation);
}

async function storeOpfsWriteReceipt(
	directory: FileSystemDirectoryHandle, path: string, generation: string,
): Promise<void> {
	const receipts = await receiptDirectory(directory, true);
	if (!receipts) {
		let local = localReceipts.get(directory);
		if (!local) localReceipts.set(directory, local = new Map());
		local.set(path, generation);
		return;
	}
	const handle = await receipts.getFileHandle(path, { create: true });
	const writer = await handle.createWritable();
	try {
		await writer.write(generation);
		await writer.close();
	} catch (error) {
		try { await writer.abort(); }
		catch (failure) { throw new AggregateError([error, failure], 'The OPFS write receipt could not be discarded.', { cause: failure }); }
		throw error;
	}
}

async function currentReceipt(directory: FileSystemDirectoryHandle, path: string): Promise<string | undefined> {
	const receipts = await receiptDirectory(directory, false);
	if (receipts === null) return localReceipts.get(directory)?.get(path);
	if (!receipts) return undefined;
	try {
		const handle = await receipts.getFileHandle(path);
		const file = await handle.getFile();
		if (file.size !== 36) return undefined;
		const receipt = await file.text();
		return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(receipt) ? receipt : undefined;
	} catch (error) {
		if (opfsNativeExceptionName(error) !== 'NotFoundError') throw error;
		return undefined;
	}
}

export async function clearOpfsWriteReceipt(directory: FileSystemDirectoryHandle, path: string): Promise<void> {
	const receipts = await receiptDirectory(directory, false);
	if (receipts === null) localReceipts.get(directory)?.delete(path);
	if (!receipts) return;
	try { await receipts.removeEntry(path); }
	catch (error) { if (opfsNativeExceptionName(error) !== 'NotFoundError') throw error; }
}

export interface OpfsFileRemoval {
	readonly exact?: boolean;
	readonly generation?: string;
	readonly modifiedBefore?: number;
	readonly acceptSuperseded?: boolean;
	readonly beforeRemove?: () => void;
}

/** A pathname removal is only authorized for a file observed under the mutation lock. */
export async function removeOpfsFile(
	directory: FileSystemDirectoryHandle, path: string, options: OpfsFileRemoval = {},
): Promise<boolean> {
	const { exact, generation, modifiedBefore, acceptSuperseded, beforeRemove } = options;
	let handle: FileSystemFileHandle;
	try { handle = await directory.getFileHandle(path); }
	catch (error) {
		if (opfsNativeExceptionName(error) !== 'NotFoundError') throw error;
		if (generation === undefined || await currentReceipt(directory, path) === generation) {
			await clearOpfsWriteReceipt(directory, path);
		}
		return true;
	}
	if (modifiedBefore !== undefined) {
		const { lastModified } = await handle.getFile();
		if (!Number.isFinite(lastModified) || !(lastModified < modifiedBefore)) return false;
	}
	if (generation !== undefined) {
		const receipt = await currentReceipt(directory, path);
		if (receipt !== generation) {
			if (acceptSuperseded && receipt !== undefined) return false;
			throw new DOMException('The OPFS writer no longer owns the staged path.', 'NoModificationAllowedError');
		}
	}
	beforeRemove?.();
	if (exact) await verifyOpfsRemoval(directory, path, () => directory.removeEntry(path));
	else {
		try { await directory.removeEntry(path); }
		catch (error) { if (opfsNativeExceptionName(error) !== 'NotFoundError') throw error; }
	}
	await clearOpfsWriteReceipt(directory, path);
	return true;
}

export async function verifyOpfsRemoval(
	directory: FileSystemDirectoryHandle, path: string, remove: () => Promise<unknown>,
): Promise<void> {
	let removal: { error: unknown } | undefined;
	try { await remove(); }
	catch (error) { removal = { error }; }
	try { await directory.getFileHandle(path); }
	catch (error) {
		if (opfsNativeExceptionName(error) === 'NotFoundError') return;
		if (removal) throw new AggregateError(
			[removal.error, error], 'Exact OPFS deletion could not verify its result.', { cause: error },
		);
		throw error;
	}
	if (removal) throw removal.error;
	throw new Error('Exact OPFS deletion left its referenced path present.');
}
