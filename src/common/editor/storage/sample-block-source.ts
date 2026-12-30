/* SPDX-License-Identifier: AGPL-3.0-only */

import type { StorageRecord } from './media-records.ts';
import type { SourceRecordRepository } from './source-record-repository.ts';
import { normalizePcmChunkFrames } from './pcm-chunk-geometry.ts';
import { cloneStorageValue } from './storage-clone.ts';
import { createId, PENDING_SOURCE_RETENTION_MS } from './source-write-common.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';

export const SAMPLE_BLOCK_SOURCE_STORAGE = 'sample-block-sequence';

export interface SampleBlockReference {
	readonly start: number;
	readonly frameCount: number;
	/** Null represents an implicit Audacity silence block. */
	readonly poolStartFrame: number | null;
}

export async function publishSampleBlockSource(
	records: Pick<SourceRecordRepository, 'getMetadata' | 'putDerivedMetadataIfBaseCurrent'>,
	sourceId: string,
	baseSourceId: string,
	channels: readonly (readonly SampleBlockReference[])[],
	metadata: Readonly<Record<string, unknown>>,
): Promise<StorageRecord> {
	if (!sourceId || !baseSourceId || sourceId === baseSourceId) throw new Error('Distinct source and backing source ids are required.');
	const snapshot = cloneStorageValue(metadata);
	const blockSnapshot = cloneStorageValue(channels);
	const base = await records.getMetadata(baseSourceId);
	assertSampleBlockBacking(base);
	const frameCount = positive(snapshot.frameCount);
	const sampleRate = positive(snapshot.sampleRate);
	const chunkFrames = normalizePcmChunkFrames(snapshot.chunkFrames);
	validateSampleBlockLayout(blockSnapshot, snapshot.channelCount, frameCount, positive(base.frameCount ?? base.frameLength));
	const record: StorageRecord = {
		...snapshot, id: sourceId, baseSourceId,
		storage: SAMPLE_BLOCK_SOURCE_STORAGE, sourceToken: `${sourceId}:blocks:${createId('write')}`,
		sampleBlockChannels: blockSnapshot, frameCount, frameLength: frameCount,
		sampleRate, channelCount: blockSnapshot.length, chunkFrames, chunkCount: Math.ceil(frameCount / chunkFrames),
		uncompressedBytes: 0, storedBytes: 0,
		committedAt: new Date().toISOString(),
		pendingProjectUntil: new Date(Date.now() + PENDING_SOURCE_RETENTION_MS).toISOString(),
	};
	const result = await records.putDerivedMetadataIfBaseCurrent(record, base);
	if (result !== 'published') throw new Error(`Sample-block source publication was refused: ${result}.`);
	return cloneStorageValue(record);
}

export function assertSampleBlockBacking(base: StorageRecord | null): asserts base is StorageRecord {
	if (!base || base.channelCount !== 1 || base.baseSourceId
		|| base.storage === SAMPLE_BLOCK_SOURCE_STORAGE || base.storage === 'copy-on-write') {
		throw new Error('A physical mono backing source is required.');
	}
}

export function validateSampleBlockLayout(
	channels: unknown, channelCount: unknown, frameCount: number, poolFrames: number,
	poolOverflowMessage = 'Invalid sample-block source range.',
): asserts channels is readonly (readonly SampleBlockReference[])[] {
	if (!Array.isArray(channels) || channels.length < 1 || channels.length > 2 || channels.length !== channelCount) {
		throw new Error('Invalid sample-block source channel layout.');
	}
	for (const blocks of channels) {
		if (!Array.isArray(blocks)) throw new Error('Invalid sample-block source channel layout.');
		let end = 0;
		for (const value of blocks) {
			const block = value as Partial<SampleBlockReference> | null;
			if (!block || block.start !== end) throw new Error('Invalid sample-block source range.');
			const length = positive(block.frameCount);
			const start = block.poolStartFrame;
			if (length > frameCount - end || (start !== null && (typeof start !== 'number'
				|| !isSafeIntegerInRange(start, 0)))) {
				throw new Error('Invalid sample-block source range.');
			}
			if (start !== null && length > poolFrames - start) throw new Error(poolOverflowMessage);
			end += length;
		}
	}
}

function positive(value: unknown): number {
	if (!isSafeIntegerInRange(value, 1)) throw new Error('Sample-block geometry must be a positive safe integer.');
	return Number(value);
}
