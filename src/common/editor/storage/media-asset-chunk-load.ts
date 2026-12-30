/* SPDX-License-Identifier: AGPL-3.0-only */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { createAbortGuard } from '../../foundation/abort-error.ts';
import { matchesMediaAssetChunk, mediaAssetChunkBlob, mediaAssetChunkData, type MediaAssetChunkRecords } from './media-asset-chunk-records.ts';
import { MEDIA_ASSET_STREAM_CHUNK_BYTES } from './media-asset-chunk-schema.ts';
import { trustedMediaContentSha256 } from './media-content-provenance.ts';
import type { StorageRecord } from './media-records.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

const throwIfAborted = createAbortGuard('Media storage was cancelled.');

export async function loadMediaAssetChunks(
	chunks: Pick<MediaAssetChunkRecords, 'chunks'>, record: StorageRecord, missingMessage: string, signal?: AbortSignal,
): Promise<Blob> {
	throwIfAborted(signal);
	const sourceId = record.sourceId;
	const token = typeof record.mediaChunkToken === 'string' ? record.mediaChunkToken : '';
	const expectedBytes = record.size;
	const expectedSha256 = trustedMediaContentSha256(record);
	if (!isNonEmptyString(sourceId)
		|| !token
		|| typeof expectedBytes !== 'number'
		|| !isSafeIntegerInRange(expectedBytes, 0)) throw new Error(missingMessage);
	const expectedChunks = expectedBytes === 0
		? 0
		: Math.ceil(expectedBytes / MEDIA_ASSET_STREAM_CHUNK_BYTES);
	if (record.mediaChunkBytes !== MEDIA_ASSET_STREAM_CHUNK_BYTES
		|| typeof record.mediaChunkCount !== 'number'
		|| !Number.isSafeInteger(record.mediaChunkCount)
		|| record.mediaChunkCount < 0
		|| record.mediaChunkCount !== expectedChunks) throw new Error(missingMessage);
	const parts: BlobPart[] = [];
	const digest = expectedSha256 ? sha256.create() : null;
	let index = 0;
	let size = 0;
	for await (const { primaryKey, value } of chunks.chunks(token, {
		count: expectedChunks, errorMessage: missingMessage, signal,
		readAhead: { sourceId, size: expectedBytes },
	})) {
		throwIfAborted(signal);
		const chunk = mediaAssetChunkData(value);
		const expectedChunkBytes = Math.min(MEDIA_ASSET_STREAM_CHUNK_BYTES, expectedBytes - size);
		if (!chunk || !matchesMediaAssetChunk(chunk, primaryKey, sourceId, token, index, expectedChunkBytes)) {
			throw new Error(missingMessage);
		}
		const body = chunk.payload;
		if (digest) {
			const buffer = body instanceof ArrayBuffer ? body : await body.arrayBuffer();
			throwIfAborted(signal);
			if (buffer.byteLength !== expectedChunkBytes) throw new Error(missingMessage);
			digest.update(new Uint8Array(buffer));
		}
		parts.push(expectedChunks === 1 ? body : mediaAssetChunkBlob(body));
		size += chunk.byteLength;
		index += 1;
	}
	throwIfAborted(signal);
	if (size !== expectedBytes
		|| index !== expectedChunks
		|| (digest && bytesToHex(digest.digest()) !== expectedSha256)) throw new Error(missingMessage);
	return new Blob(parts, { type: String(record.mimeType || '') });
}
