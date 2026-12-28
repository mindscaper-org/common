/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	PCM_ENCODING_WAVPACK_F32_V1,
	compressionStatistics,
	normalizePcmSampleRate,
	packPlanarFloat32,
	validatePcmGeometry,
} from '../wavpack/index.js';
import type { StorageRecord } from './media-records.ts';
import { snapshotDerivedSourceChunk, type DerivedSourceChunkSnapshot } from './derived-source-chunk.ts';
import type { MediaAssetStagingRepository } from './media-asset-staging-repository.ts';
import { normalizePcmChunkFrames } from './pcm-chunk-geometry.ts';
import type { PcmRepository } from './pcm-repository.ts';
import type { SourceRecordRepository } from './source-record-repository.ts';
import { checkSourceOverridePosition, sourceOverrideIndices } from './source-overlay-inventory.ts';
import {
	PENDING_SOURCE_RETENTION_MS,
	cleanupFailure,
	createId,
} from './source-write-common.ts';

interface DerivedSourceWriteOptions {
	readonly records: Pick<SourceRecordRepository,
		'getMetadata' | 'getMetadataMany' | 'chunkEntries' | 'writeChunk' | 'deleteChunks' | 'putDerivedMetadataIfBaseCurrent' | 'deleteMetadataIfCurrent'>;
	readonly pcm: Pick<PcmRepository, 'encode' | 'decodeRecord' | 'optimizationMode'>;
	readonly staging: Pick<MediaAssetStagingRepository, 'acquire'>;
	readonly database: () => Promise<IDBDatabase | null>;
}

// Rebase a sparse overlay onto its physical root before reads need a long ancestry walk.
const MATERIALIZE_AT_DEPENDENCY_COUNT = 16;

export type DerivedSourceChunks =
	| { readonly kind: 'snapshot'; readonly chunks: readonly DerivedSourceChunkSnapshot[] }
	| { readonly kind: 'stream'; readonly chunks: AsyncIterable<unknown> };

export async function writeDerivedSource(
	options: DerivedSourceWriteOptions,
	sourceId: string,
	baseSourceId: string,
	replacements: DerivedSourceChunks,
	authored: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<StorageRecord> {
	signal?.throwIfAborted();
	if (replacements.kind === 'snapshot' ? replacements.chunks.length === 0
		: !(Symbol.asyncIterator in Object(replacements.chunks))) {
		throw new Error('At least one replacement source chunk is required.');
	}
	const [base, target] = await options.records.getMetadataMany([baseSourceId, sourceId]);
	signal?.throwIfAborted();
	if (!base) throw new Error('The immutable base source could not be found.');
	if (target) throw existingSourceError(sourceId);
	const frameCount = Number(base.frameCount ?? base.frameLength);
	if (!Number.isSafeInteger(frameCount) || frameCount < 1) throw new RangeError('The base source frame count is invalid.');
	const storedChunkCount = Number(base.chunkCount);
	const chunkFrames = normalizePcmChunkFrames(base.chunkFrames ?? (storedChunkCount === 1 ? frameCount : undefined));
	const { channelCount } = validatePcmGeometry(chunkFrames, base.channelCount);
	const sampleRate = normalizePcmSampleRate(base.sampleRate ?? 48_000);
	const expectedChunkCount = Math.ceil(frameCount / chunkFrames);
	if (base.chunkCount != null && storedChunkCount !== expectedChunkCount) {
		throw new RangeError('The base source chunk count does not match its chunk size.');
	}
	if (authored.sampleRate != null && Number(authored.sampleRate) !== sampleRate) {
		throw new RangeError('A derived source must keep its base sample rate.');
	}
	if (authored.chunkFrames != null && Number(authored.chunkFrames) !== chunkFrames) {
		throw new RangeError('A derived source must keep its base chunk size.');
	}
	if (authored.channelCount != null && Number(authored.channelCount) !== channelCount) {
		throw new RangeError('A derived source must keep its base channel count.');
	}
	const dependencies = await sourceDependencies(options.records, base, signal);
	const materialize = dependencies.length >= MATERIALIZE_AT_DEPENDENCY_COUNT;
	const physicalBase = dependencies.at(-1)!;
	const framesAt = (index: number) => Math.min(chunkFrames, frameCount - index * chunkFrames);
	const token = `${sourceId}:cow:${createId('write')}`;
	const seenIndices = new Set<number>();
	const admitChunk = (input: DerivedSourceChunkSnapshot, replacementIndex: number) => {
		const index = Number(input.index);
		if (!Number.isSafeInteger(index) || index < 0 || index >= expectedChunkCount || seenIndices.has(index)) throw new Error('A derived source contains an invalid replacement chunk index.');
		seenIndices.add(index);
		if (input.channels.length !== channelCount) throw new Error('A derived source replacement has the wrong channel count.');
		const expectedFrames = framesAt(index);
		if (input.channels.some(channel => channel.length !== expectedFrames)) throw new Error('A derived source replacement has the wrong frame count.');
		return { ...input, index, frames: expectedFrames, createdAt: Date.now() + replacementIndex };
	};
	const chunks = replacements.kind === 'snapshot' ? replacements.chunks.map(admitChunk) : [];
	const database = await options.database();
	signal?.throwIfAborted();
	const stage = await options.staging.acquire(token, { mediaChunkToken: token }, database);
	let uncompressedBytes = 0;
	let storedBytes = 0;
	let wavpackChunkCount = 0;
	let rawChunkCount = 0;
	let possiblyPublished: StorageRecord | undefined;
	try {
		const writeChunk = async ({ index, frames, channels, createdAt }: Readonly<{
			index: number; frames: number; channels: readonly Float32Array[]; createdAt: number;
		}>): Promise<void> => {
			signal?.throwIfAborted();
			const stored = database ? await options.pcm.encode(packPlanarFloat32(channels), {
				frames, channelCount, sampleRate, priority: 'foreground', allowRawOnFailure: true, signal,
			}) : null;
			const rawBytes = frames * channelCount * Float32Array.BYTES_PER_ELEMENT;
			signal?.throwIfAborted();
			await options.records.writeChunk({
				key: `${token}:${String(index).padStart(10, '0')}`, sourceToken: token, index, frames, createdAt,
				...(stored
					? { encoding: stored.encoding, payload: stored.payload, pcmCrc32: stored.pcmCrc32 }
					: { channels: channels.map((channel) => channel.buffer instanceof ArrayBuffer
						&& channel.byteLength === channel.buffer.byteLength ? channel.buffer : new Float32Array(channel).buffer) }),
			}, stage, { renew: true });
			signal?.throwIfAborted();
			uncompressedBytes += stored?.uncompressedBytes ?? rawBytes;
			storedBytes += stored?.storedBytes ?? rawBytes;
			if (stored?.encoding === PCM_ENCODING_WAVPACK_F32_V1) wavpackChunkCount++;
			else rawChunkCount++;
		};
		if (replacements.kind === 'snapshot') {
			for (const chunk of chunks) await writeChunk(chunk);
		} else {
			for await (const input of replacements.chunks) {
				signal?.throwIfAborted();
				await writeChunk(admitChunk(snapshotDerivedSourceChunk(input), seenIndices.size));
			}
			if (!seenIndices.size) throw new Error('At least one replacement source chunk is required.');
		}
		if (materialize) {
			const selective = options.pcm.optimizationMode !== 'speed';
			for (const owner of dependencies) {
				signal?.throwIfAborted();
				if (owner.storage !== 'copy-on-write') break;
				if (!owner.sourceToken) throw new Error('A derived source has no storage token.');
				const ownerIndices = new Set<number>();
				for await (const stored of options.records.chunkEntries(owner.sourceToken, selective, signal)) {
					signal?.throwIfAborted();
					const index = Number(stored.index);
					if (!Number.isSafeInteger(index) || index < 0 || index >= expectedChunkCount || ownerIndices.has(index)) {
						throw new Error('A derived source contains an invalid stored replacement chunk index.');
					}
					ownerIndices.add(index);
					const expectedFrames = framesAt(index);
					if (Number(stored.frames) !== expectedFrames) {
						throw new Error('A derived source replacement has incompatible PCM geometry.');
					}
					checkSourceOverridePosition(owner, index, true);
					if (seenIndices.has(index)) continue;
					const decoded = await options.pcm.decodeRecord(await stored.load(signal), owner, signal);
					if (decoded.frames !== expectedFrames || decoded.channels.length !== channelCount) {
						throw new Error('A derived source replacement has incompatible PCM geometry.');
					}
					await writeChunk({
						index, frames: expectedFrames, channels: decoded.channels, createdAt: Date.now(),
					});
					seenIndices.add(index);
				}
				if (owner.overrideChunkCount !== undefined
					&& Number(owner.overrideChunkCount) !== ownerIndices.size) {
					throw new Error('A derived source is missing stored replacement chunks.');
				}
			}
		}
		const record: StorageRecord = {
			...authored,
			id: sourceId,
			storage: 'copy-on-write',
			baseSourceId: materialize ? physicalBase.id : baseSourceId,
			sourceToken: token,
			channelCount, frameLength: frameCount, frameCount, chunkFrames, chunkCount: expectedChunkCount,
			overrideChunkCount: seenIndices.size,
			overrideChunkIndices: sourceOverrideIndices(seenIndices),
			sampleRate,
			pcmEncodingVersion: database ? 1 : undefined,
			...compressionStatistics({ uncompressedBytes, storedBytes, wavpackChunkCount, rawChunkCount }),
			committedAt: new Date().toISOString(),
			pendingProjectUntil: new Date(Date.now() + PENDING_SOURCE_RETENTION_MS).toISOString(),
		};
		signal?.throwIfAborted();
		possiblyPublished = record;
		const publication = await options.records.putDerivedMetadataIfBaseCurrent(
			record, base, materialize ? dependencies : undefined, stage,
		);
		if (publication === 'published') return record;
		possiblyPublished = undefined;
		if (publication === 'target-exists') throw existingSourceError(sourceId);
		throw new Error('The immutable base source changed before publication.');
	} catch (error) {
		try {
			if (possiblyPublished) await options.records.deleteMetadataIfCurrent(possiblyPublished);
			await options.records.deleteChunks(token);
			await stage.release();
		} catch (cleanupError) {
			throw cleanupFailure(error, cleanupError);
		}
		throw error;
	}
}

async function sourceDependencies(
	records: Pick<SourceRecordRepository, 'getMetadata'>,
	base: StorageRecord,
	signal?: AbortSignal,
): Promise<StorageRecord[]> {
	const dependencies = [base];
	const seen = new Set<string>();
	let source = base;
	while (source.storage === 'copy-on-write') {
		if (!source.id || seen.has(source.id)) {
			throw new Error('The immutable source dependency graph contains a cycle.');
		}
		seen.add(source.id);
		if (!source.baseSourceId) throw new Error('A copy-on-write source has no immutable base source.');
		const parent = await records.getMetadata(source.baseSourceId);
		signal?.throwIfAborted();
		if (!parent) throw new Error(`Copy-on-write source dependency ${source.baseSourceId} is missing.`);
		if (parent.id !== source.baseSourceId) {
			throw new Error('Owned source metadata does not match its requested identity.');
		}
		source = parent;
		dependencies.push(source);
	}
	return dependencies;
}

function existingSourceError(sourceId: string): Error {
	return new Error(`Immutable source ${sourceId} already exists.`);
}
