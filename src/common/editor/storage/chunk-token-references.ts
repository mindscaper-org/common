/* SPDX-License-Identifier: AGPL-3.0-only */

import { request } from '../../media/indexeddb.ts';

/** Reuse reachability results only within the transaction that owns these indexes. */
export function chunkTokenReferenceCheck(...indexes: IDBIndex[]): (token: unknown) => Promise<boolean> {
	const known = new Map<string, boolean>();
	return async token => {
		if (typeof token !== 'string' || !token) return false;
		const cached = known.get(token);
		if (cached !== undefined) return cached;
		for (const index of indexes) {
			if (await request(index.openKeyCursor(token))) {
				known.set(token, true);
				return true;
			}
		}
		known.set(token, false);
		return false;
	};
}

export function addChunkTokenReferences(
	tokens: Set<string>, values: Iterable<unknown>, key: 'sourceToken' | 'mediaChunkToken' | 'spoolToken',
): void {
	for (const value of values) {
		const token = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
		if (typeof token === 'string' && token) tokens.add(token);
	}
}
