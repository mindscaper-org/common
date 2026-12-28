/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	mediaAssetChunkBlob,
	mediaAssetChunkData,
	mediaAssetChunkKey,
} from './media-asset-chunk-records.ts';
import {
	captureSpoolBoundedNonNegativeInteger as boundedNonNegativeInteger,
	captureSpoolDataRecord as dataRecord,
	captureSpoolExactSum as exactSum,
	captureSpoolNonNegativeInteger as nonNegativeInteger,
	captureSpoolPositiveInteger as positiveInteger,
} from './capture-spool-validation.ts';
import { digestEncodedCaptureChunk } from './encoded-capture-chunk-digest.ts';
import { ENCODED_CAPTURE_APPEND_MAXIMUM_CHUNK_BYTES, MAXIMUM_ENCODED_CAPTURE_PACKET_CHUNKS } from './encoded-capture-spool-append.ts';
import type {
	EncodedCaptureSpoolChunk,
	EncodedCaptureSpoolChunkPort,
	EncodedCaptureSpoolRecord,
} from './encoded-capture-spool-repository.ts';

export async function* readEncodedCapturePrefix(
	record: EncodedCaptureSpoolRecord,
	chunks: Pick<EncodedCaptureSpoolChunkPort, 'chunks'>,
	digest: (payload: Blob) => Promise<string>,
): AsyncGenerator<EncodedCaptureSpoolChunk> {
	let index = 0;
	let packetSequence = 0;
	let packetChunkIndex = 0;
	let byteLength = 0;
	let packetChunkCount = 0;
	let packetPts = 0;
	let packetDuration = 0;
	let lastPtsEndMicroseconds: number | null = null;
	for await (const stored of record.chunkCount ? chunks.chunks(record.spoolToken) : []) {
		const chunk = await normalizeStoredChunk(stored.value, record, index, digest);
		if (chunk.packetSequence !== packetSequence || chunk.packetChunkIndex !== packetChunkIndex) {
			throw new Error('Encoded capture packet chunk order is invalid.');
		}
		if (packetChunkIndex === 0) {
			if (chunk.ptsMicroseconds !== (lastPtsEndMicroseconds ?? record.firstPtsMicroseconds)) {
				throw new Error('Encoded capture packet timestamps must be contiguous and monotonic.');
			}
			packetChunkCount = chunk.packetChunkCount;
			packetPts = chunk.ptsMicroseconds;
			packetDuration = chunk.durationMicroseconds;
			lastPtsEndMicroseconds = exactSum(packetPts, packetDuration, 'encoded capture packet end');
		} else if (chunk.packetChunkCount !== packetChunkCount
			|| chunk.ptsMicroseconds !== packetPts || chunk.durationMicroseconds !== packetDuration) {
			throw new Error('Encoded capture packet chunk geometry is inconsistent.');
		}
		byteLength = exactSum(byteLength, chunk.payload.size, 'encoded capture read byteLength');
		packetChunkIndex += 1;
		if (packetChunkIndex === chunk.packetChunkCount) {
			packetSequence += 1;
			packetChunkIndex = 0;
		}
		yield chunk;
		if (++index === record.chunkCount) break;
	}
	if (index !== record.chunkCount || packetSequence !== record.packetCount || packetChunkIndex !== 0
		|| byteLength !== record.byteLength
		|| lastPtsEndMicroseconds !== record.lastPtsEndMicroseconds) {
		throw new Error('The acknowledged encoded capture prefix is incomplete or inconsistent.');
	}
}

async function normalizeStoredChunk(
	value: unknown,
	record: EncodedCaptureSpoolRecord,
	index: number,
	digest: (payload: Blob) => Promise<string>,
): Promise<EncodedCaptureSpoolChunk> {
	const base = mediaAssetChunkData(value);
	const stored = dataRecord(value, `encoded capture chunk ${String(index)}`);
	if (!base || base.key !== mediaAssetChunkKey(record.spoolToken, index)
		|| base.mediaChunkToken !== record.spoolToken || base.sourceId !== record.sourceId
		|| base.index !== index || base.byteLength < 1
		|| base.byteLength > ENCODED_CAPTURE_APPEND_MAXIMUM_CHUNK_BYTES
		|| stored.captureSpoolVersion !== 1 || stored.captureSpoolId !== record.spoolId) {
		throw new Error(`Encoded capture chunk ${String(index)} ownership is invalid.`);
	}
	const packetSequence = boundedNonNegativeInteger(stored.packetSequence, record.packetCount - 1, 'encoded capture packet sequence');
	const packetChunkCount = boundedPositiveInteger(stored.packetChunkCount, MAXIMUM_ENCODED_CAPTURE_PACKET_CHUNKS, 'encoded capture packet chunkCount');
	const packetChunkIndex = boundedNonNegativeInteger(stored.packetChunkIndex, packetChunkCount - 1, 'encoded capture packet chunk index');
	const sha256 = digestText(stored.payloadSha256);
	const customPayload = digest === digestEncodedCaptureChunk ? undefined : mediaAssetChunkBlob(base.payload);
	const actual = customPayload ? await digest(customPayload) : await digestEncodedCaptureChunk(base.payload);
	if (actual !== sha256) throw new Error(`Encoded capture chunk ${String(index)} digest changed.`);
	return Object.freeze({
		index,
		packetSequence,
		packetChunkIndex,
		packetChunkCount,
		ptsMicroseconds: nonNegativeInteger(stored.packetPtsMicroseconds, 'encoded capture packet PTS'),
		durationMicroseconds: positiveInteger(stored.packetDurationMicroseconds, 'encoded capture packet duration'),
		payload: customPayload?.slice() ?? (base.payload instanceof ArrayBuffer
			? mediaAssetChunkBlob(base.payload) : base.payload.slice()),
		sha256,
	});
}

function digestText(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) {
		throw new TypeError('Encoded capture chunk SHA-256 is invalid.');
	}
	return value;
}

function boundedPositiveInteger(value: unknown, maximum: number, name: string): number {
	const result = positiveInteger(value, name);
	if (result > maximum) throw new RangeError(`${name} exceeds its strict bound.`);
	return result;
}
