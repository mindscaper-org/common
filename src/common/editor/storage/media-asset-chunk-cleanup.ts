/* SPDX-License-Identifier: AGPL-3.0-only */

import { readCursorPage, request, transact } from '../../media/indexeddb.ts';
import { addChunkTokenReferences, chunkTokenReferenceCheck } from './chunk-token-references.ts';
import { ENCODED_CAPTURE_SPOOL_KEY_PREFIX, MEDIA_ASSET_CHUNK_STORE_NAME, MEDIA_ASSET_TOKEN_REFERENCE_INDEX_NAME } from './media-asset-chunk-schema.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME, MEDIA_ASSET_STAGING_TOKEN_INDEX_NAME } from './media-asset-staging-schema.ts';
import { hasEncodedCaptureTokenReference, memoryEncodedCaptureValues } from './encoded-capture-retention-references.ts';
import type { StorageRepositoryPort } from './repository-port.ts';

/** Reclaim old fallback chunks only after reading their current owners. */
export async function cleanupStaleMediaChunks(
	port: StorageRepositoryPort, retainedTokens: ReadonlySet<string>, cutoff: number,
): Promise<void> {
	const database = await port.database();
	if (!database) {
		const currentTokens = new Set(retainedTokens);
		addChunkTokenReferences(currentTokens, port.memory.mediaAssets.values(), 'mediaChunkToken');
		addChunkTokenReferences(currentTokens, port.memory.mediaAssetStaging.values(), 'mediaChunkToken');
		addChunkTokenReferences(currentTokens, memoryEncodedCaptureValues(port.memory.analysis, ENCODED_CAPTURE_SPOOL_KEY_PREFIX), 'spoolToken');
		for (const [key, value] of port.memory.mediaAssetChunks) {
			if (isStale(value, currentTokens, cutoff)) port.memory.mediaAssetChunks.delete(key);
		}
		return;
	}

	let afterPrimaryKey: IDBValidKey | undefined;
	while (true) {
		const page = await transact(database, MEDIA_ASSET_CHUNK_STORE_NAME, 'readonly', stores =>
			readCursorPage(stores[MEDIA_ASSET_CHUNK_STORE_NAME], {
				afterPrimaryKey,
				project: (value, key) => ({ key, stale: isStale(value, retainedTokens, cutoff) }),
			}));
		if (!page.length) return;
		afterPrimaryKey = page.at(-1)?.key;
		const candidates = page.filter(record => record.stale);
		if (candidates.length) await transact(database, [MEDIA_ASSET_CHUNK_STORE_NAME, 'mediaAssets', MEDIA_ASSET_STAGING_STORE_NAME, 'analysis'], 'readwrite',
			async ({ [MEDIA_ASSET_CHUNK_STORE_NAME]: chunks, mediaAssets, [MEDIA_ASSET_STAGING_STORE_NAME]: staging, analysis }) => {
				const referenced = chunkTokenReferenceCheck(
					mediaAssets.index(MEDIA_ASSET_TOKEN_REFERENCE_INDEX_NAME), staging.index(MEDIA_ASSET_STAGING_TOKEN_INDEX_NAME),
				);
				for (const { key } of candidates) {
					const current = await request(chunks.get(key)) as { mediaChunkToken?: unknown } | undefined;
					const token = current?.mediaChunkToken;
					if (isStale(current, retainedTokens, cutoff) && !await referenced(token)
						&& !await hasEncodedCaptureTokenReference(analysis, token)) chunks.delete(key);
				}
			});
	}
}

function isStale(value: unknown, retainedTokens: ReadonlySet<string>, cutoff: number): boolean {
	if (!value || typeof value !== 'object') return true;
	const { mediaChunkToken, createdAt } = value as { mediaChunkToken?: unknown; createdAt?: unknown };
	if (typeof mediaChunkToken !== 'string' || !mediaChunkToken) return true;
	if (retainedTokens.has(mediaChunkToken)) return false;
	const timestamp = Number(createdAt);
	return !Number.isFinite(timestamp) || timestamp < cutoff;
}
