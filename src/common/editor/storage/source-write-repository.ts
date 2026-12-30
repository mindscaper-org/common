/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	PCM_CONTAINER_STORAGE_TYPE,
	PCM_ENCODING_WAVPACK_F32_V1,
	compressionStatistics,
	normalizePcmSampleRate,
	packPlanarFloat32,
	validatePcmGeometry,
} from '../wavpack/index.js';
import { normalizeChannels, type StorageRecord } from './media-records.ts';
import { withSourceStageOperation, type MediaAssetStagingRepository } from './media-asset-staging-repository.ts';
import type { DerivedSourceChunks } from './derived-source-write.ts';
import { snapshotDerivedSourceChunk } from './derived-source-chunk.ts';
import { admitSourceStage } from './source-stage-admission.ts';
import type { OpfsRepository } from './opfs-repository.ts';
import type { PcmRepository } from './pcm-repository.ts';
import type { SourceRecordRepository } from './source-record-repository.ts';
import { normalizePcmChunkFrames } from './pcm-chunk-geometry.ts';
import { browserFileStorageFailure } from '../web-file-limit-failure.ts';
import {
	PENDING_SOURCE_RETENTION_MS,
	cleanupFailure,
	createId,
} from './source-write-common.ts';
import { cloneStorageValue } from './storage-clone.ts';
import { isNonArrayObject } from '../../foundation/non-array-object.ts';
import { isEnumerableDataPropertyDescriptor } from '../../foundation/data-property-descriptor.ts';

export interface AudioSourceWriter {
	readonly framesWritten: number;
	write(inputChannels: unknown, options?: { readonly signal?: AbortSignal }): Promise<void>;
	commit(
		extraMetadata?: Record<string, unknown>,
		options?: { readonly signal?: AbortSignal; readonly ifAbsent?: boolean; readonly expectedSourceToken?: string },
	): Promise<StorageRecord>;
	abort(): Promise<void>;
}

export interface OwnedAudioSourceWriter extends AudioSourceWriter {
	readonly stageReceipt: AudioSourceStageReceipt;
}

export interface AudioSourceStageReceipt {
	readonly version: 1;
	readonly sourceId: string;
	readonly sourceToken: string;
}

interface AudioBufferLike {
	readonly numberOfChannels: number;
	readonly length: number;
	readonly sampleRate: number;
	getChannelData(channel: number): Float32Array;
}

export interface SourceWriteRepositoryOptions {
	readonly records: SourceRecordRepository;
	readonly staging: MediaAssetStagingRepository;
	readonly pcm: PcmRepository;
	readonly opfs: OpfsRepository;
	readonly database: () => Promise<IDBDatabase | null>;
	readonly deleteStoredSource: (source: StorageRecord) => Promise<void>;
}

/** A create-only source write lost its source identity to another publication. */
export class SourceAlreadyExistsError extends Error {
	constructor(sourceId: string) {
		super(`Source ${sourceId} already exists; if-absent publication was refused.`);
		this.name = 'SourceAlreadyExistsError';
	}
}

/** Replacing this source would invalidate a retained or newer generation. */
export class SourceReplacementRetainedError extends Error {
	constructor(sourceId: string) {
		super(`Source ${sourceId} is retained or changed and cannot be replaced in place.`);
		this.name = 'SourceReplacementRetainedError';
	}
}

/** Atomic source publication and bounded PCM writers. */
export class SourceWriteRepository {
	readonly #options: SourceWriteRepositoryOptions;

	constructor(options: SourceWriteRepositoryOptions) {
		this.#options = options;
	}

	createStageReceipt(sourceId: string): AudioSourceStageReceipt {
		if (!sourceId) throw new Error('A source id is required.');
		return Object.freeze({
			version: 1,
			sourceId,
			sourceToken: `${sourceId}:pending:${createId('write')}`,
		});
	}

	begin(sourceId: string, metadata: Record<string, unknown> = {}): Promise<OwnedAudioSourceWriter> {
		return this.#beginOwned(this.createStageReceipt(sourceId), metadata, false);
	}

	beginOwned(receiptValue: unknown, metadata: Record<string, unknown> = {}): Promise<OwnedAudioSourceWriter> {
		return this.#beginOwned(receiptValue, metadata, true);
	}

	async #beginOwned(
		receiptValue: unknown,
		metadata: Record<string, unknown>,
		checkPublished: boolean,
	): Promise<OwnedAudioSourceWriter> {
		const { requirePersistentPcm, pcmEncodingPolicy, ...sourceMetadata } = metadata;
		const persistedMetadata = cloneStorageValue(sourceMetadata);
		if (pcmEncodingPolicy !== undefined && pcmEncodingPolicy !== 'wavpack-required') {
			throw new RangeError('The explicit PCM encoding policy must require WavPack.');
		}
		const requireWavPack = pcmEncodingPolicy === 'wavpack-required';
		const stageReceipt = normalizeAudioSourceStageReceipt(receiptValue);
		const { sourceId, sourceToken: token } = stageReceipt;
		const writeSampleRate = normalizePcmSampleRate(persistedMetadata.sampleRate ?? 48_000);
		const declaredChunkFrames = persistedMetadata.chunkFrames == null
			? null
			: normalizePcmChunkFrames(persistedMetadata.chunkFrames);
		const database = await this.#options.database();
		const { writer: opfsWriter, stage } = await admitSourceStage(this.#options, database, token, persistedMetadata, checkPublished);
		const persistEncodedChunks = Boolean(opfsWriter || database);
		if ((requirePersistentPcm || requireWavPack) && !persistEncodedChunks) {
			await stage.release();
			throw new Error('Large audio imports require IndexedDB or OPFS storage.');
		}
		let chunkIndex = 0;
		let totalFrames = 0;
		let channelCount: number | null = null;
		let nominalChunkFrames: number | null = null;
		let previousChunkFrames: number | null = null;
		let regularChunkLayout = true;
		let uncompressedBytes = 0;
		let storedBytes = 0;
		let wavpackChunkCount = 0;
		let rawChunkCount = 0;
		let state: 'open' | 'committing' | 'committed' | 'aborting' | 'aborted' = 'open';
		let activeWrite: Promise<void> | null = null;
		let abortPromise: Promise<void> | null = null;
		const options = this.#options;
		const assertWriteOpen = (signal?: AbortSignal): void => {
			throwIfAborted(signal);
			if (state !== 'open') throw new Error('The source writer was closed during an active write.');
		};
		let bodyDiscarded = false;
		const abortOpenWriter = (): Promise<void> => {
			if (abortPromise) return abortPromise;
			if (state === 'committing' || state === 'committed' || state === 'aborted') return Promise.resolve();
			state = 'aborting';
			const pendingWrite = activeWrite;
			abortPromise = Promise.resolve().then(async () => {
				if (pendingWrite) await pendingWrite.catch(() => undefined);
				if (!bodyDiscarded) {
					if (opfsWriter) await opfsWriter.abort();
					else await options.records.deleteChunks(token, stage);
					bodyDiscarded = true;
				}
				await stage.release({ retireReceipt: true });
				state = 'aborted';
			}).catch((error: unknown) => {
				abortPromise = null;
				throw error;
			});
			return abortPromise;
		};
		const failClosed = async (error: Error): Promise<never> => {
			try {
				await abortOpenWriter();
			} catch (cleanupError) {
				throw cleanupFailure(error, cleanupError);
			}
			throw error;
		};

		return {
			stageReceipt,
			get framesWritten() { return totalFrames; },
			async write(inputChannels, { signal } = {}) {
				throwIfAborted(signal);
				if (state === 'aborting') {
					await failClosed(new Error('The source writer is closed.'));
				}
				if (state !== 'open') throw new Error('The source writer is closed.');
				if (activeWrite) {
					await failClosed(new Error('Concurrent source writes are not supported.'));
				}
				let finishWrite!: () => void;
				activeWrite = new Promise<void>((resolve) => { finishWrite = resolve; });
				try {
					const channels = normalizeChannels(inputChannels);
					if (!channels.length) return;
					const frameLength = channels[0].length;
					const width = channels.length;
					if (channelCount !== null && width !== channelCount) throw new Error('Source channel count changed during a write.');
					const payload = persistEncodedChunks ? packPlanarFloat32(channels) : null;
					let memoryPlanes: ArrayBuffer[] | undefined;
					if (!payload) {
						validatePcmGeometry(frameLength, width);
						if (channels.some((channel) => channel.length !== frameLength)) {
							throw new Error('All source channels must contain the same number of frames.');
						}
						memoryPlanes = channels.map((channel) => new Float32Array(channel).buffer);
					}
					await stage.checkpoint();
					assertWriteOpen(signal);
					const stored = payload ? await options.pcm.encode(payload, {
						frames: frameLength, channelCount: width, sampleRate: writeSampleRate,
						priority: requireWavPack ? 'migration' : 'foreground',
						signal, allowRawOnFailure: !requireWavPack, requireWavPack,
					}) : null;
					assertWriteOpen(signal);
					if (opfsWriter && stored) {
						try {
							await opfsWriter.write({
								...stored, frames: frameLength, channelCount: width, sampleRate: writeSampleRate,
								chunkFrames: declaredChunkFrames ?? nominalChunkFrames ?? frameLength,
							});
						} catch (error) { throw browserFileStorageFailure('OPFS audio source write', error); }
					} else {
						await options.records.writeChunk({
							key: `${token}:${String(chunkIndex).padStart(10, '0')}`, sourceToken: token,
							index: chunkIndex, frames: frameLength, createdAt: Date.now(),
							...(stored
								? { encoding: stored.encoding, payload: stored.payload, pcmCrc32: stored.pcmCrc32 }
								: { channels: memoryPlanes }),
						}, stage);
					}
					// The storage acknowledgement settles this packet. A writer abort still owns its cleanup.
					assertWriteOpen();
					channelCount ??= width;
					if (nominalChunkFrames === null) nominalChunkFrames = frameLength;
					else if (previousChunkFrames !== nominalChunkFrames || frameLength > nominalChunkFrames) regularChunkLayout = false;
					previousChunkFrames = frameLength;
					chunkIndex++;
					totalFrames += frameLength;
					const rawBytes = frameLength * width * Float32Array.BYTES_PER_ELEMENT;
					uncompressedBytes += stored?.uncompressedBytes ?? rawBytes;
					storedBytes += stored?.storedBytes ?? rawBytes;
					if (stored?.encoding === PCM_ENCODING_WAVPACK_F32_V1) wavpackChunkCount++;
					else rawChunkCount++;
				} finally {
					activeWrite = null;
					finishWrite();
				}
			},
			async commit(extraMetadata = {}, { signal, ifAbsent = true, expectedSourceToken } = {}) {
				throwIfAborted(signal);
				if (!ifAbsent && !expectedSourceToken) throw new TypeError('An expected source generation is required for replacement.');
				if (ifAbsent && expectedSourceToken) throw new TypeError('A create-only source commit cannot name a replacement generation.');
				if (state === 'aborting') {
					await failClosed(new Error('The source writer is closed.'));
				}
				if (state !== 'open') throw new Error('The source writer is closed.');
				if (activeWrite) {
					await failClosed(new Error('A source cannot be committed while a write is active.'));
				}
				if (!chunkIndex || !channelCount || !totalFrames) {
					throw new Error('A persisted audio source must contain at least one PCM frame.');
				}
				const authored = cloneStorageValue(extraMetadata);
				if (authored.sampleRate != null && normalizePcmSampleRate(authored.sampleRate) !== writeSampleRate) {
					throw new Error('Source sample rate changed between beginSourceWrite() and commit().');
				}
				const declaredChannelCount = authored.channelCount ?? persistedMetadata.channelCount;
				if (declaredChannelCount != null && Number(declaredChannelCount) !== channelCount) {
					throw new Error('Source channel count changed between beginSourceWrite() and commit().');
				}
				const requestedChunkFrames = authored.chunkFrames ?? declaredChunkFrames ?? (regularChunkLayout ? nominalChunkFrames : null);
				const committedChunkFrames = requestedChunkFrames == null ? null : normalizePcmChunkFrames(requestedChunkFrames);
				if (opfsWriter && committedChunkFrames !== (declaredChunkFrames ?? nominalChunkFrames)
					|| committedChunkFrames !== null && (!regularChunkLayout
						|| (chunkIndex === 1 ? totalFrames > committedChunkFrames : nominalChunkFrames !== committedChunkFrames))) {
					throw new Error('The source chunk size does not match the stored chunks.');
				}
				state = 'committing';
				let previous: StorageRecord | null;
				let writerStatistics: Record<string, unknown> | null;
				try {
					await stage.checkpoint();
					throwIfAborted(signal);
					previous = ifAbsent ? null : await options.records.getMetadata(sourceId);
					throwIfAborted(signal);
					try { writerStatistics = opfsWriter ? await opfsWriter.close() : null; }
					catch (error) { throw opfsWriter ? browserFileStorageFailure('OPFS audio source close', error) : error; }
					throwIfAborted(signal);
				} catch (error) {
					state = 'aborting';
					try {
						await abortOpenWriter();
					} catch (cleanupError) {
						throw cleanupFailure(error, cleanupError);
					}
					throw error;
				}
				const statistics = writerStatistics || compressionStatistics({
					uncompressedBytes,
					storedBytes,
					wavpackChunkCount,
					rawChunkCount,
				});
				const record: StorageRecord = {
					...persistedMetadata,
					...authored,
					id: sourceId,
					storage: opfsWriter ? PCM_CONTAINER_STORAGE_TYPE : 'indexeddb-chunks',
					sourceToken: token,
					path: opfsWriter?.path,
					channelCount,
					sampleRate: writeSampleRate,
					frameLength: totalFrames,
					frameCount: totalFrames,
					chunkFrames: committedChunkFrames,
					chunkCount: chunkIndex,
					pcmEncodingVersion: persistEncodedChunks ? 1 : undefined,
					...statistics,
					committedAt: new Date().toISOString(),
					pendingProjectUntil: new Date(Date.now() + PENDING_SOURCE_RETENTION_MS).toISOString(),
				};
				let definitelyRefused = false;
				try {
					throwIfAborted(signal);
					if (!await options.records.publishStagedMetadata(record, stage, ifAbsent, expectedSourceToken)) {
						definitelyRefused = true;
						throw ifAbsent
							? new SourceAlreadyExistsError(sourceId)
							: new SourceReplacementRetainedError(sourceId);
					}
				} catch (error) {
					if (!definitelyRefused) {
						try {
							if (previous) await options.records.compareAndSwapMetadata(record, previous);
							else await options.records.deleteMetadataIfCurrent(record);
						} catch (reconciliationError) {
							// Keep the new payload if publication cannot be disproved or restored;
							// metadata must never be left pointing at storage we delete here.
							state = 'committed';
							throw cleanupFailure(error, reconciliationError);
						}
					}
					state = 'aborting';
					try {
						await abortOpenWriter();
					} catch (cleanupError) {
						throw cleanupFailure(error, cleanupError);
					}
					throw error;
				}
				state = 'committed';
				if (previous) await options.deleteStoredSource(previous).catch(() => undefined);
				return cloneStorageValue(record);
			},
			abort() {
				return abortOpenWriter();
			},
		};
	}

	/** Remove only an unpublished stage carrying this exact random write capability. */
	async discardStageIfCurrent(receiptValue: unknown): Promise<boolean> {
		const receipt = normalizeAudioSourceStageReceipt(receiptValue);
		return withSourceStageOperation(receipt.sourceToken, async () => {
			const stage = await this.#options.records.discardUnpublishedStage(receipt.sourceToken);
			if (stage === false) return false;
			await stage?.discardPath(this.#options.opfs);
			return true;
		});
	}

	async writeDerived(
		sourceId: string,
		baseSourceId: string,
		replacementChunks: readonly unknown[] | AsyncIterable<unknown>,
		metadata: Record<string, unknown> = {},
		signal?: AbortSignal,
	): Promise<StorageRecord> {
		if (!sourceId || !baseSourceId || sourceId === baseSourceId) throw new Error('Distinct source and base source ids are required.');
		signal?.throwIfAborted();
		const snapshot = cloneStorageValue(metadata);
		const replacements: DerivedSourceChunks = Array.isArray(replacementChunks)
			? { kind: 'snapshot', chunks: replacementChunks.map(snapshotDerivedSourceChunk) }
			: { kind: 'stream', chunks: replacementChunks as AsyncIterable<unknown> };
		const { writeDerivedSource } = await import('./derived-source-write.ts');
		return writeDerivedSource(this.#options, sourceId, baseSourceId, replacements, snapshot, signal);
	}

	async writeAudioBuffer(
		sourceId: string,
		audioBuffer: AudioBufferLike,
		metadata: Record<string, unknown> = {},
		{ chunkFrames = 65_536 } = {},
	): Promise<StorageRecord> {
		if (!audioBuffer?.numberOfChannels || !audioBuffer?.length || !audioBuffer?.getChannelData) {
			throw new TypeError('A non-empty AudioBuffer is required.');
		}
		const boundedChunkFrames = normalizePcmChunkFrames(chunkFrames ?? 65_536);
		const writer = await this.begin(sourceId, {
			...metadata,
			sampleRate: audioBuffer.sampleRate,
			channelCount: audioBuffer.numberOfChannels,
			chunkFrames: boundedChunkFrames,
		});
		try {
			for (let offset = 0; offset < audioBuffer.length; offset += boundedChunkFrames) {
				const end = Math.min(audioBuffer.length, offset + boundedChunkFrames);
				const channels = Array.from(
					{ length: audioBuffer.numberOfChannels },
					(_, channel) => audioBuffer.getChannelData(channel).subarray(offset, end),
				);
				await writer.write(channels);
			}
			return await writer.commit();
		} catch (error) {
			await writer.abort();
			throw error;
		}
	}
}

export function normalizeAudioSourceStageReceipt(value: unknown): AudioSourceStageReceipt {
	if (!isNonArrayObject(value)
		|| (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
		throw new TypeError('Audio source stage receipt must be a closed data record.');
	}
	const record = value as Record<PropertyKey, unknown>;
	const keys = Reflect.ownKeys(record);
	const expectedKeys = ['version', 'sourceId', 'sourceToken'];
	if (keys.length !== expectedKeys.length || expectedKeys.some((key) => !keys.includes(key))) {
		throw new TypeError('Audio source stage receipt has an invalid closed shape.');
	}
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(record, key);
		if (typeof key !== 'string' || !isEnumerableDataPropertyDescriptor(descriptor)) {
			throw new TypeError(`Audio source stage receipt.${String(key)} must be an enumerable data property.`);
		}
	}
	if (record.version !== 1) throw new RangeError('Audio source stage receipt version must be 1.');
	const sourceId = canonicalReceiptText(record.sourceId, 'sourceId');
	const sourceToken = canonicalReceiptText(record.sourceToken, 'sourceToken');
	if (!sourceToken.startsWith(`${sourceId}:pending:write-`)) {
		throw new Error('Audio source stage receipt token does not belong to sourceId.');
	}
	return Object.freeze({
		version: 1,
		sourceId,
		sourceToken,
	});
}

function canonicalReceiptText(value: unknown, name: string): string {
	if (typeof value !== 'string' || !value.length || value !== value.trim()
		|| value !== value.normalize('NFC') || value.length > 1_024
		|| /[\u0000-\u001f\u007f]/u.test(value)) {
		throw new TypeError(`Audio source stage receipt ${name} must be canonical text.`);
	}
	return value;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	if (signal.reason instanceof Error) throw signal.reason;
	throw new DOMException('The source write was cancelled.', 'AbortError');
}
