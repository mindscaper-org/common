/* SPDX-License-Identifier: AGPL-3.0-only */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { digestMediaContent, digestMediaContentBytes } from '../../media/content-digest.ts';
import { createAbortGuard } from '../../foundation/abort-error.ts';
import { matchesMediaAssetChunk, mediaAssetChunkBlob, mediaAssetChunkData, type MediaAssetChunkRecords } from './media-asset-chunk-records.ts';
import { MEDIA_ASSET_CHUNK_STORAGE_TYPE, MEDIA_ASSET_STREAM_CHUNK_BYTES } from './media-asset-chunk-schema.ts';
import type { OpfsBinaryInspection } from './opfs-binary-inspection.ts';
import type { OpfsRepository } from './opfs-repository.ts';
import type { StorageRecord } from './media-records.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';
import { isNonEmptyString } from '../../foundation/scalar-admission.ts';

type MissingMediaChunk = Readonly<{ status: 'missing'; reason: 'chunk' }>;

export type MediaAssetBinaryInspection = OpfsBinaryInspection | MissingMediaChunk;
export type MediaAssetBinaryVerification = Readonly<{ status: 'present' } | { status: 'corrupt'; reason: 'size' | 'digest' }>
	| Extract<MediaAssetBinaryInspection, { status: 'missing' }>;
export interface MediaAssetBinaryInspectionPorts {
	readonly opfs: Pick<OpfsRepository, 'inspectBinaryRecord'>;
	readonly chunks: Pick<MediaAssetChunkRecords, 'chunks'>;
}

const throwIfAborted = createAbortGuard('Media binary inspection was cancelled.');

/** Open existing retained containers without flattening backend errors into absence or reading whole bodies. */
export async function inspectMediaAssetBinaryRecord(
	record: StorageRecord,
	ports: MediaAssetBinaryInspectionPorts,
	{ signal }: Readonly<{ signal?: AbortSignal }> = {},
): Promise<MediaAssetBinaryInspection> {
	throwIfAborted(signal);
	try {
		if (record.storage === 'opfs' || record.storage === 'indexeddb-blob') {
			const result = await ports.opfs.inspectBinaryRecord(record, { signal });
			throwIfAborted(signal);
			return result;
		}
		if (record.storage !== MEDIA_ASSET_CHUNK_STORAGE_TYPE) {
			throw new TypeError('Unsupported media binary storage layout for inspection.');
		}
		const parts: BlobPart[] = [];
		const missing = await inspectChunks(record, ports, (payload, count) => {
			parts.push(count === 1 ? payload : mediaAssetChunkBlob(payload));
		}, signal);
		throwIfAborted(signal);
		return missing ?? Object.freeze({ status: 'present', body: new Blob(parts, { type: String(record.mimeType || '') }) });
	} catch (error) {
		throwIfAborted(signal);
		throw error;
	}
}

/** Authenticate a retained body without assembling a container from IndexedDB chunks. */
export async function verifyMediaAssetBinaryRecord(
	record: StorageRecord, ports: MediaAssetBinaryInspectionPorts, expected: Readonly<{ size: number; sha256: string }>,
	signal?: AbortSignal,
): Promise<MediaAssetBinaryVerification> {
	throwIfAborted(signal);
	if (record.storage === MEDIA_ASSET_CHUNK_STORAGE_TYPE) {
		const digest = record.size === expected.size ? sha256.create() : null;
		const pending: Blob[] = [];
		let singleton: ArrayBuffer | undefined;
		const missing = await inspectChunks(record, ports, (payload, count) => {
			if (!digest) return;
			// A legacy body can fail when read. Validate the rest of the inventory before opening it.
			if (pending.length === 0 && payload instanceof ArrayBuffer) {
				if (count === 1) singleton = payload;
				else digest.update(new Uint8Array(payload));
			} else pending.push(mediaAssetChunkBlob(payload));
		}, signal);
		throwIfAborted(signal);
		if (missing) return missing;
		if (!digest) return Object.freeze({ status: 'corrupt', reason: 'size' });
		for (const part of pending) {
			throwIfAborted(signal);
			const buffer = await part.arrayBuffer();
			throwIfAborted(signal);
			if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== part.size) {
				throw new Error('Retained media chunk returned an inexact body.');
			}
			digest.update(new Uint8Array(buffer));
		}
		const actual = singleton
			? await digestMediaContentBytes(singleton, { signal, joinOnAbort: true })
			: bytesToHex(digest.digest());
		return verifiedDigest(actual, expected.sha256);
	}
	const inspected = await inspectMediaAssetBinaryRecord(record, ports, { signal });
	if (inspected.status === 'missing') return inspected;
	if (inspected.body.size !== expected.size) return Object.freeze({ status: 'corrupt', reason: 'size' });
	const actual = await digestMediaContent(inspected.body, { signal, joinOnAbort: true });
	throwIfAborted(signal);
	return verifiedDigest(actual, expected.sha256);
}

function verifiedDigest(actual: string, expected: string): MediaAssetBinaryVerification {
	return Object.freeze(actual === expected ? { status: 'present' } : { status: 'corrupt', reason: 'digest' });
}

async function inspectChunks(
	record: StorageRecord,
	ports: MediaAssetBinaryInspectionPorts,
	visit: (payload: Blob | ArrayBuffer, count: number) => void,
	signal?: AbortSignal,
): Promise<MissingMediaChunk | null> {
	const { sourceId, mediaChunkToken: token, size: expectedBytes, mediaChunkCount: expectedChunks } = record;
	if (!isNonEmptyString(sourceId)
		|| !isNonEmptyString(token)
		|| typeof expectedBytes !== 'number' || !isSafeIntegerInRange(expectedBytes, 0)
		|| typeof expectedChunks !== 'number' || !isSafeIntegerInRange(expectedChunks, 0)
		|| record.mediaChunkBytes !== MEDIA_ASSET_STREAM_CHUNK_BYTES
		|| expectedChunks !== Math.ceil(expectedBytes / MEDIA_ASSET_STREAM_CHUNK_BYTES)) throw malformed();
	let size = 0, index = 0;
	let completeInventory = true;
	for await (const { primaryKey, value } of ports.chunks.chunks(token, {
		signal,
		onCount(count) {
			if (count > expectedChunks) throw malformed();
			completeInventory = count === expectedChunks;
		},
	})) {
		throwIfAborted(signal);
		if (index >= expectedChunks) throw malformed();
		if (value === undefined) return Object.freeze({ status: 'missing', reason: 'chunk' });
		const chunk = mediaAssetChunkData(value);
		const expectedChunkBytes = Math.min(MEDIA_ASSET_STREAM_CHUNK_BYTES, expectedBytes - size);
		if (!chunk || !matchesMediaAssetChunk(chunk, primaryKey, sourceId, token, index, expectedChunkBytes)) throw malformed();
		if (completeInventory) visit(chunk.payload, expectedChunks);
		size += chunk.byteLength;
		index += 1;
	}
	throwIfAborted(signal);
	if (index !== expectedChunks || size !== expectedBytes) return Object.freeze({ status: 'missing', reason: 'chunk' });
	return null;
}

function malformed(): TypeError { return new TypeError('Retained media chunk geometry or ownership is malformed.'); }
