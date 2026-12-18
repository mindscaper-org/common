/* SPDX-License-Identifier: AGPL-3.0-only */

import { aup4PoolImportFailure, operationError } from './aup4-worker-values.js';

const IMPORT_CHUNK_BYTES = 1024 * 1024;

interface ImportFile {
	readonly size: number;
	slice(start: number, end: number): Pick<Blob, 'arrayBuffer'>;
}

interface ImportPool {
	importDb(path: string, read: () => Promise<Uint8Array | undefined>): Promise<number>;
	unlink(path: string): boolean;
}

interface ImportStorageContext {
	checkCancelled(): void;
	progress(value: number, phase: 'importing'): void;
}

/** Returns false when a failed private copy can be retried within the memory budget. */
export async function stageAudacityImportInPool(
	pool: ImportPool, path: string, file: ImportFile, memoryLimit: number, context: ImportStorageContext,
): Promise<boolean> {
	let offset = 0;
	const inputFailure: { cause?: { error: unknown } } = {};
	context.checkCancelled();
	try {
		pool.unlink(path);
		await pool.importDb(path, async () => {
			context.checkCancelled();
			if (offset >= file.size) return undefined;
			const end = Math.min(file.size, offset + IMPORT_CHUNK_BYTES);
			try {
				const buffer = await file.slice(offset, end).arrayBuffer();
				if (buffer.byteLength !== end - offset) throw operationError('The selected Audacity file ended before its declared size.', 'INVALID_FILE');
				context.checkCancelled();
				offset = end;
				context.progress(offset / file.size, 'importing');
				return new Uint8Array(buffer);
			} catch (error: unknown) {
				inputFailure.cause = { error };
				throw error;
			}
		});
		context.checkCancelled();
		return true;
	} catch (error: unknown) {
		let cleaned = true;
		try { pool.unlink(path); } catch { cleaned = false; }
		context.checkCancelled();
		if (inputFailure.cause) throw inputFailure.cause.error;
		if (!cleaned || (error instanceof Error && (error.name === 'AbortError' || ('code' in error && error.code === 'ABORTED')))) throw error;
		if (file.size > memoryLimit) throw aup4PoolImportFailure(error, { size: file.size, memoryLimit });
		return false;
	}
}
