/* SPDX-License-Identifier: AGPL-3.0-only */

const nativeExceptionName = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')!.get!;

export function opfsNativeExceptionName(error: unknown): string | undefined {
	try { return Reflect.apply(nativeExceptionName, error, []) as string; }
	catch { return undefined; }
}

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
