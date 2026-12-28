/* SPDX-License-Identifier: AGPL-3.0-only */

import { request, transact } from '../../media/indexeddb.ts';
import { BINARY_PATH_REFERENCE_INDEX_NAME, ENCODED_CAPTURE_OPFS_PATH_PREFIX } from './media-asset-chunk-schema.ts';
import { MEDIA_ASSET_STAGING_PATH_INDEX_NAME, MEDIA_ASSET_STAGING_STORE_NAME } from './media-asset-staging-schema.ts';
import { DERIVATIVE_CACHE_ENTRY_STORE_NAME, VIDEO_DERIVATIVE_STORE_NAME } from './derivative-cache-entry.ts';
import type { StorageRepositoryPort } from './repository-port.ts';

/** Current binary reachability, without materializing a catalog-sized media inventory. */
export async function hasStoredBinaryPathReference(port: StorageRepositoryPort, path: string, exceptLease?: string): Promise<boolean> {
	if (path.startsWith(ENCODED_CAPTURE_OPFS_PATH_PREFIX)) {
		const { hasEncodedCapturePathReference } = await import('./encoded-capture-retention-references.ts');
		if (await hasEncodedCapturePathReference(port, path)) return true;
	}
	const database = await port.database();
	const stores = ['sources', 'mediaAssets', VIDEO_DERIVATIVE_STORE_NAME, DERIVATIVE_CACHE_ENTRY_STORE_NAME];
	if (!database) {
		for (const records of [port.memory.sources, port.memory.mediaAssets, port.memory.videoDerivatives, port.memory.mediaAssetStaging]) {
			for (const [key, value] of records) {
				if (records === port.memory.mediaAssetStaging && key === exceptLease) continue;
				if (value && typeof value === 'object' && 'path' in value && value.path === path) return true;
			}
		}
		return false;
	}
	return transact(database, [...stores, MEDIA_ASSET_STAGING_STORE_NAME], 'readonly', async (records) => {
		for (const store of stores) {
			if (await request(records[store]!.index(BINARY_PATH_REFERENCE_INDEX_NAME).openKeyCursor(path))) return true;
		}
		const staging = records[MEDIA_ASSET_STAGING_STORE_NAME]!;
		const index = staging.index(MEDIA_ASSET_STAGING_PATH_INDEX_NAME);
		const cursor = await request(index.openKeyCursor(path));
		return Boolean(cursor && (cursor.primaryKey !== exceptLease || await request(index.count(path)) > 1));
	});
}
