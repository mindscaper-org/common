/* SPDX-License-Identifier: AGPL-3.0-only */

import { readCursorPage, request, transact } from '../../media/indexeddb.ts';
import { addChunkTokenReferences, chunkTokenReferenceCheck } from './chunk-token-references.ts';
import { SOURCE_TOKEN_REFERENCE_INDEX_NAME } from './indexeddb-schema.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME, MEDIA_ASSET_STAGING_TOKEN_INDEX_NAME } from './media-asset-staging-schema.ts';
import { normalizeRawPcmSpoolGlobalInventory, RAW_PCM_SPOOL_GLOBAL_INVENTORY_KEY } from './raw-pcm-spool-global-inventory.ts';
import type { StorageRepositoryPort } from './repository-port.ts';

/** Reclaim unpublished chunks in bounded pages, rechecking candidates in the deleting transaction. */
export async function cleanupStaleSourceChunks(
	port: StorageRepositoryPort, retainedTokens: ReadonlySet<string>, cutoff: number,
): Promise<void> {
	const stale = (value: unknown) => isStale(value, retainedTokens, cutoff);
	const database = await port.database();
	if (!database) {
		const currentTokens = new Set(retainedTokens);
		addChunkTokenReferences(currentTokens, port.memory.sources.values(), 'sourceToken');
		addChunkTokenReferences(currentTokens, port.memory.mediaAssetStaging.values(), 'mediaChunkToken');
		for (const token of rawSpoolTokens(port.memory.analysis.get(RAW_PCM_SPOOL_GLOBAL_INVENTORY_KEY))) currentTokens.add(token);
		for (const [key, value] of port.memory.sourceChunks) {
			if (isStale(value, currentTokens, cutoff)) port.memory.sourceChunks.delete(key);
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
		if (candidates.length) await transact(database, ['sourceChunks', 'sources', MEDIA_ASSET_STAGING_STORE_NAME, 'analysis'], 'readwrite',
			async ({ sourceChunks, sources, [MEDIA_ASSET_STAGING_STORE_NAME]: staging, analysis }) => {
				const referenced = chunkTokenReferenceCheck(
					sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME), staging.index(MEDIA_ASSET_STAGING_TOKEN_INDEX_NAME),
				);
				const reserved = new Set<unknown>(rawSpoolTokens(await request(analysis.get(RAW_PCM_SPOOL_GLOBAL_INVENTORY_KEY))));
				for (const { key } of candidates) {
					const current = await request(sourceChunks.get(key)) as { sourceToken?: unknown } | undefined;
					if (stale(current) && !reserved.has(current?.sourceToken) && !await referenced(current?.sourceToken)) sourceChunks.delete(key);
				}
			});
	}
}

function rawSpoolTokens(entry: unknown): string[] {
	const inventory = entry && typeof entry === 'object' && 'value' in entry ? entry.value : undefined;
	return inventory == null ? [] : normalizeRawPcmSpoolGlobalInventory(inventory).entries.map(({ spoolToken }) => spoolToken);
}

function isStale(value: unknown, retainedTokens: ReadonlySet<string>, cutoff: number): boolean {
	if (!value || typeof value !== 'object') return false;
	const { sourceToken, createdAt } = value as { sourceToken?: unknown; createdAt?: unknown };
	return (typeof sourceToken !== 'string' || !retainedTokens.has(sourceToken)) && Number(createdAt) < cutoff;
}
