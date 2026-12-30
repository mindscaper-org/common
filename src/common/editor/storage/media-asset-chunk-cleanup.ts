/* SPDX-License-Identifier: AGPL-3.0-only */

import { addChunkTokenReferences, chunkTokenReferenceCheck } from './chunk-token-references.ts';
import { ENCODED_CAPTURE_SPOOL_KEY_PREFIX, MEDIA_ASSET_CHUNK_STORE_NAME, MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME, MEDIA_ASSET_TOKEN_REFERENCE_INDEX_NAME } from './media-asset-chunk-schema.ts';
import { MEDIA_ASSET_STAGING_STORE_NAME, MEDIA_ASSET_STAGING_TOKEN_INDEX_NAME } from './media-asset-staging-schema.ts';
import { hasEncodedCaptureTokenReference, memoryEncodedCaptureValues } from './encoded-capture-retention-references.ts';
import { deleteStaleIndexedChunks } from './stale-chunk-query.ts';
import type { StorageRepositoryPort } from './repository-port.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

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

	await deleteStaleIndexedChunks(database, {
		chunkStore: MEDIA_ASSET_CHUNK_STORE_NAME, tokenIndex: MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME, retainedTokens,
		stale: value => isStale(value, retainedTokens, cutoff),
		referenceStores: ['mediaAssets', MEDIA_ASSET_STAGING_STORE_NAME, 'analysis'],
		referenceCheck({ mediaAssets, [MEDIA_ASSET_STAGING_STORE_NAME]: staging, analysis }) {
			return chunkTokenReferenceCheck([
				mediaAssets.index(MEDIA_ASSET_TOKEN_REFERENCE_INDEX_NAME), staging.index(MEDIA_ASSET_STAGING_TOKEN_INDEX_NAME),
			], token => hasEncodedCaptureTokenReference(analysis, token));
		},
	});
}

function isStale(value: unknown, retainedTokens: ReadonlySet<string>, cutoff: number): boolean {
	if (!value || typeof value !== 'object') return true;
	const { mediaChunkToken, createdAt } = value as { mediaChunkToken?: unknown; createdAt?: unknown };
	if (!isNonEmptyString(mediaChunkToken)) return true;
	if (retainedTokens.has(mediaChunkToken)) return false;
	const timestamp = Number(createdAt);
	return !Number.isFinite(timestamp) || timestamp < cutoff;
}
