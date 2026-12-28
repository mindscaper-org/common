/* SPDX-License-Identifier: AGPL-3.0-only */

export const MEDIA_ASSET_CHUNK_STORE_NAME = 'mediaAssetChunks';
export const MEDIA_ASSET_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
export const MEDIA_ASSET_CHUNK_TOKEN_INDEX_NAME = 'mediaChunkToken';
export const MEDIA_ASSET_CHUNK_STORAGE_TYPE = 'indexeddb-media-chunks-v1';
export const MEDIA_ASSET_TOKEN_REFERENCE_INDEX_NAME = 'mediaChunkToken';
export const BINARY_PATH_REFERENCE_INDEX_NAME = 'path';

// Durable capture owners for fallback chunks and OPFS bodies.
export const ENCODED_CAPTURE_SPOOL_KEY_PREFIX = 'framescaper-encoded-capture-spool-v1:';
export const ENCODED_CAPTURE_OPFS_CHUNK_KEY_PREFIX = 'framescaper-capture-opfs-chunk-v1:';
export const ENCODED_CAPTURE_OPFS_PATH_PREFIX = 'framescaper-capture-';

export const ENCODED_CAPTURE_TOKEN_INDEX = 'value.spoolToken';
export const ENCODED_CAPTURE_OPFS_PATH_INDEX = 'value.path';

export function encodedCaptureSpoolKey(projectId: string, spoolId: string): string {
	return `${ENCODED_CAPTURE_SPOOL_KEY_PREFIX}${encodeURIComponent(projectId)}:${encodeURIComponent(spoolId)}`;
}
