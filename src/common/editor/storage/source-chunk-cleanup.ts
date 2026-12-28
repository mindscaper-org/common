/* SPDX-License-Identifier: AGPL-3.0-only */

import { request, transact } from '../../media/indexeddb.ts';
import { addChunkTokenReferences, chunkTokenReferenceCheck } from './chunk-token-references.ts';
import { BINARY_PATH_REFERENCE_INDEX_NAME } from './media-asset-chunk-schema.ts';
import { SOURCE_TOKEN_REFERENCE_INDEX_NAME } from './indexeddb-schema.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME, MEDIA_ASSET_STAGING_TOKEN_INDEX_NAME } from './media-asset-staging-schema.ts';
import { normalizeRawPcmSpoolGlobalInventory, RAW_PCM_SPOOL_GLOBAL_INVENTORY_KEY } from './raw-pcm-spool-global-inventory.ts';
import { deleteStaleIndexedChunks } from './stale-chunk-query.ts';
import type { StorageRepositoryPort } from './repository-port.ts';

/** Collect only the index keys used to retain PCM generations and OPFS paths. */
export async function indexedSourceRetentionRoots(database: IDBDatabase): Promise<{ tokens: Set<string>; paths: Set<string> }> {
	const tokens = new Set<string>(), paths = new Set<string>();
	await transact(database, 'sources', 'readonly', async ({ sources }) => {
		await Promise.all([
			collectStringKeys(sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME), tokens),
			collectStringKeys(sources.index(BINARY_PATH_REFERENCE_INDEX_NAME), paths),
		]);
	});
	return { tokens, paths };
}

function collectStringKeys(index: IDBIndex, target: Set<string>): Promise<void> {
	return new Promise((resolve, reject) => {
		const scan = index.openKeyCursor(undefined, 'nextunique');
		scan.onerror = () => { reject(scan.error ?? new Error('Could not read source retention keys.')); };
		scan.onsuccess = () => {
			try {
				const cursor = scan.result;
				if (!cursor) { resolve(); return; }
				if (typeof cursor.key === 'string' && cursor.key) target.add(cursor.key);
				cursor.continue();
			} catch (error) { reject(error); }
		};
	});
}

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

	await deleteStaleIndexedChunks(database, {
		chunkStore: 'sourceChunks', tokenIndex: 'sourceToken', retainedTokens, stale,
		referenceStores: ['sources', MEDIA_ASSET_STAGING_STORE_NAME, 'analysis'],
		referenceCheck({ sources, [MEDIA_ASSET_STAGING_STORE_NAME]: staging, analysis }) {
			let reserved: ReadonlySet<string> | undefined;
			return chunkTokenReferenceCheck([
				sources.index(SOURCE_TOKEN_REFERENCE_INDEX_NAME), staging.index(MEDIA_ASSET_STAGING_TOKEN_INDEX_NAME),
			], async token => {
				reserved ??= new Set(rawSpoolTokens(await request(analysis.get(RAW_PCM_SPOOL_GLOBAL_INVENTORY_KEY))));
				return reserved.has(token);
			});
		},
	});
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
