/* SPDX-License-Identifier: AGPL-3.0-only */

import { readCursorPage, request, transact } from '../../media/indexeddb.ts';
import type { StorageRepositoryPort } from './repository-port.ts';

/** Reclaim unpublished chunks in bounded pages, rechecking candidates in the deleting transaction. */
export async function cleanupStaleSourceChunks(
	port: StorageRepositoryPort, retainedTokens: ReadonlySet<string>, cutoff: number,
): Promise<void> {
	const stale = (value: unknown) => isStale(value, retainedTokens, cutoff);
	const database = await port.database();
	if (!database) {
		for (const [key, value] of port.memory.sourceChunks) {
			if (stale(value)) port.memory.sourceChunks.delete(key);
		}
		return;
	}

	let afterPrimaryKey: IDBValidKey | undefined;
	while (true) {
		const page = await transact(database, 'sourceChunks', 'readonly', ({ sourceChunks }) => readCursorPage(sourceChunks, {
			afterPrimaryKey,
			project: (value, key) => ({ key, stale: stale(value) }),
		}));
		if (!page.length) return;
		afterPrimaryKey = page.at(-1)?.key;
		const candidates = page.filter(record => record.stale);
		if (candidates.length) await transact(database, 'sourceChunks', 'readwrite', async ({ sourceChunks }) => {
			for (const { key } of candidates) {
				if (stale(await request(sourceChunks.get(key)))) sourceChunks.delete(key);
			}
		});
	}
}

function isStale(value: unknown, retainedTokens: ReadonlySet<string>, cutoff: number): boolean {
	if (!value || typeof value !== 'object') return false;
	const { sourceToken, createdAt } = value as { sourceToken?: unknown; createdAt?: unknown };
	return (typeof sourceToken !== 'string' || !retainedTokens.has(sourceToken)) && Number(createdAt) < cutoff;
}
