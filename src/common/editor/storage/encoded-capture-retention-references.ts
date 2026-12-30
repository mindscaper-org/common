/* SPDX-License-Identifier: AGPL-3.0-only */

import { transact } from '../../media/indexeddb.ts';
import {
	ENCODED_CAPTURE_OPFS_CHUNK_KEY_PREFIX, ENCODED_CAPTURE_OPFS_PATH_INDEX,
	ENCODED_CAPTURE_SPOOL_KEY_PREFIX, ENCODED_CAPTURE_TOKEN_INDEX,
} from './media-asset-chunk-schema.ts';
import type { StorageRepositoryPort } from './repository-port.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

/** Read current spool roots in the transaction that can remove their fallback bytes. */
export function hasEncodedCaptureTokenReference(analysis: IDBObjectStore, token: unknown): Promise<boolean> {
	return isNonEmptyString(token)
		? hasReferenceKey(analysis.index(ENCODED_CAPTURE_TOKEN_INDEX), token, ENCODED_CAPTURE_SPOOL_KEY_PREFIX)
		: Promise.resolve(false);
}

export function* memoryEncodedCaptureValues(
	analysis: ReadonlyMap<string, unknown>, prefix: string,
): Generator<Readonly<Record<string, unknown>>> {
	for (const [key, entry] of analysis) {
		if (!key.startsWith(prefix) || !entry || typeof entry !== 'object' || !('value' in entry)) continue;
		if (entry.value && typeof entry.value === 'object') yield entry.value as Record<string, unknown>;
	}
}

export async function hasEncodedCapturePathReference(port: StorageRepositoryPort, path: string): Promise<boolean> {
	const database = await port.database();
	if (database) return transact(database, 'analysis', 'readonly', ({ analysis }) =>
		hasReferenceKey(analysis.index(ENCODED_CAPTURE_OPFS_PATH_INDEX), path, ENCODED_CAPTURE_OPFS_CHUNK_KEY_PREFIX));
	for (const value of memoryEncodedCaptureValues(port.memory.analysis, ENCODED_CAPTURE_OPFS_CHUNK_KEY_PREFIX)) {
		if (value.path === path) return true;
	}
	return false;
}

function hasReferenceKey(index: IDBIndex, value: string, prefix: string): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const opening = index.openKeyCursor(value);
		opening.onerror = () => { reject(opening.error); };
		opening.onsuccess = () => {
			const cursor = opening.result;
			if (!cursor) resolve(false);
			else if (typeof cursor.primaryKey === 'string' && cursor.primaryKey.startsWith(prefix)) resolve(true);
			else cursor.continue();
		};
	});
}
