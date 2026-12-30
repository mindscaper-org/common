/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	PCM_ENCODING_RAW_F32LE,
	PCM_ENCODING_WAVPACK_F32_V1,
	PcmStorageCorruptionError,
	crc32,
	exactArrayBuffer,
	minimumWavPackSavings,
	maximumWavPackPayloadBytes,
	pcmRawByteLength,
	pcmPayloadByteLength,
	validatePcmCrc32,
	unpackOwnedPlanarFloat32,
	unpackPlanarFloat32,
} from '../wavpack/pcm.js';
import { WavPackCodecClient } from '../wavpack/client.js';
import { wavPackBackendRetryability } from '../wavpack/codec-backend-error.ts';
import { WorkerRequestTimeoutError } from '../worker-protocol.ts';
import type { CodecResult, EncodedPcm, PcmCodec } from './pcm-wavpack-encode.ts';
import { SourceReadConnectionError } from './source-read-recovery.ts';
import {
	sourceChunkFromLegacyRecord,
	type StorageRecord,
} from './media-records.ts';
import type { AudioEditorOptimizationMode } from '../performance-preferences.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';
import { thrownValueMessage } from '../../foundation/thrown-value-message.ts';

interface DecodedPcmChunk {
	readonly index: number;
	readonly frames: number;
	readonly channels: readonly Float32Array[];
}

export interface PcmRepositoryOptions {
	readonly codec?: PcmCodec | null;
	readonly codecFactory?: (() => PcmCodec) | null;
}

/** A required encoding failed after the source PCM geometry was admitted. */
export class RequiredWavPackEncodingError extends Error {
	constructor(cause: unknown) {
		super(thrownValueMessage(cause), { cause });
		this.name = 'RequiredWavPackEncodingError';
	}
}

/** Lossless PCM encoding and record validation boundary. */
export class PcmRepository {
	#codec: PcmCodec | null;
	readonly #codecFactory: () => PcmCodec;
	readonly #ownsCodec: boolean;
	#circuitOpen = false;
	#optimizationMode: AudioEditorOptimizationMode = 'memory';
	#checksumUnavailable = false;

	constructor({ codec = null, codecFactory = null }: PcmRepositoryOptions = {}) {
		this.#codec = codec;
		this.#codecFactory = codecFactory || (() => new WavPackCodecClient() as PcmCodec);
		this.#ownsCodec = !codec;
	}

	get optimizationMode(): AudioEditorOptimizationMode { return this.#optimizationMode; }

	setOptimizationMode(mode: AudioEditorOptimizationMode): void {
		if (mode !== 'memory' && mode !== 'speed') throw new RangeError('PCM optimization mode must be memory or speed.');
		this.#optimizationMode = mode;
	}

	async encode(rawInput: unknown, {
		frames,
		channelCount,
		sampleRate,
		priority,
		signal,
		allowRawOnFailure,
		requireWavPack = false,
	}: {
		readonly frames: number;
		readonly channelCount: number;
		readonly sampleRate: number;
		readonly priority: string;
		readonly signal?: AbortSignal;
		readonly allowRawOnFailure: boolean;
		readonly requireWavPack?: boolean;
	}): Promise<EncodedPcm> {
		throwIfAborted(signal);
		const rawBytes = pcmRawByteLength(frames, channelCount);
		if (pcmPayloadByteLength(rawInput) !== rawBytes) {
			throw new RangeError('Raw PCM payload does not match its declared geometry.');
		}
		const rawPayload = exactBuffer(rawInput);
		if (!requireWavPack && (rawBytes <= minimumWavPackSavings(rawBytes)
			|| (this.#optimizationMode === 'speed' && priority !== 'migration'))) {
			const checked = await this.#checksum(rawPayload, { frames, channelCount, sampleRate, priority, signal });
			return rawEncodedPcm(checked.payload, checked.pcmCrc32);
		}
		const pcmCrc32 = crc32(rawPayload);
		const rawResult = (): EncodedPcm => rawEncodedPcm(rawPayload, pcmCrc32);
		if (this.#circuitOpen) {
			if (allowRawOnFailure && !requireWavPack) return rawResult();
			const error = new Error('WavPack encoding is disabled for this session after a codec failure.');
			throw requireWavPack ? new RequiredWavPackEncodingError(error) : error;
		}
		let codec: PcmCodec | undefined;
		try {
			codec = this.#codecInstance();
			const encoded = await codec.encode(rawPayload.slice(0), {
				frames, channelCount, sampleRate, priority, signal, pcmCrc32, transferInput: true, requireWavPack,
			});
			const { admitWavPackEncoding } = await import('./pcm-wavpack-encode.ts');
			throwIfAborted(signal);
			return await admitWavPackEncoding(codec, rawPayload, encoded, {
				frames, channelCount, sampleRate, priority, signal, pcmCrc32, requireWavPack,
			}) ?? rawResult();
		} catch (error) {
			throwIfCodecCancelled(error, signal);
			if ((!codec || codec === this.#codec) && !isRetryableCodecFailure(error)) this.#circuitOpen = true;
			if (requireWavPack) throw new RequiredWavPackEncodingError(error);
			if (allowRawOnFailure) return rawResult();
			throw error;
		}
	}

	async decodeRecord(
		record: Record<string, unknown>,
		source: StorageRecord,
		signal?: AbortSignal,
		priority = 'foreground',
	): Promise<DecodedPcmChunk> {
		throwIfAborted(signal);
		if (Array.isArray(record?.channels)) {
			const channelCount = Number(source?.channelCount);
			if (isSafeIntegerInRange(channelCount, 1) && record.channels.length !== channelCount) {
				throw new PcmStorageCorruptionError('Legacy PCM channel count does not match the source.', 'PCM_RECORD_GEOMETRY');
			}
			return sourceChunkFromLegacyRecord(record);
		}
		let frames: number;
		let channelCount: number;
		let rawBytes: number;
		let input: unknown;
		let payloadBytes: number;
		let expectedCrc32: number;
		try {
			frames = Number(record?.frames);
			channelCount = Number(source?.channelCount);
			rawBytes = pcmRawByteLength(frames, channelCount);
			input = record?.payload;
			payloadBytes = pcmPayloadByteLength(input);
			expectedCrc32 = Number(record?.pcmCrc32);
			validatePcmCrc32(expectedCrc32);
		} catch (error) {
			throw new PcmStorageCorruptionError(
				'Persisted PCM record has invalid geometry.',
				'PCM_RECORD_GEOMETRY',
				{ cause: error },
			);
		}
		let rawPayload: ArrayBuffer;
		let ownsDecodedPayload: boolean;
		if (record.encoding === PCM_ENCODING_RAW_F32LE) {
			if (payloadBytes !== rawBytes) {
				throw new PcmStorageCorruptionError('Raw persisted PCM has invalid geometry.', 'PCM_RECORD_GEOMETRY');
			}
			const checked = await this.#checksum(exactBuffer(input), {
				frames, channelCount, sampleRate: Number(source.sampleRate) || 48_000,
				priority, signal, pcmCrc32: expectedCrc32,
			});
			rawPayload = checked.payload;
			ownsDecodedPayload = checked.owned;
		} else if (record.encoding === PCM_ENCODING_WAVPACK_F32_V1) {
			if (!payloadBytes || payloadBytes > maximumWavPackPayloadBytes(frames, channelCount)) {
				throw new PcmStorageCorruptionError(
					'Persisted WavPack PCM has invalid bounded geometry.',
					'PCM_RECORD_GEOMETRY',
				);
			}
			const payload = exactBuffer(input);
			try {
				const decoded = await this.#codecInstance().decode(payload, {
					encoding: record.encoding,
					frames,
					channelCount,
					sampleRate: source.sampleRate || 48_000,
					pcmCrc32: expectedCrc32,
					priority,
					signal,
					transferInput: true,
				});
				if (pcmPayloadByteLength(decoded?.payload) !== rawBytes) {
					throw new PcmStorageCorruptionError(
						'Decoded WavPack PCM failed its geometry or CRC-32.',
						'PCM_CRC_MISMATCH',
					);
				}
				rawPayload = exactBuffer(decoded.payload);
			} catch (error) {
				throwIfCodecCancelled(error, signal);
				if (error instanceof PcmStorageCorruptionError) throw error;
				const retryable = wavPackBackendRetryability(error);
				if (retryable) throw new SourceReadConnectionError(error);
				if (retryable === false) throw error;
				if (isRetryableCodecFailure(error)) throw error;
				throw new PcmStorageCorruptionError(
					'Persisted WavPack PCM could not be decoded losslessly.',
					errorCode(error) || 'PCM_WAVPACK_DECODE',
					{ cause: error },
				);
			}
			const checked = await this.#checksum(rawPayload, {
				frames, channelCount, sampleRate: Number(source.sampleRate) || 48_000,
				priority, signal, pcmCrc32: expectedCrc32,
			});
			rawPayload = checked.payload;
			ownsDecodedPayload = checked.owned;
		} else {
			throw new PcmStorageCorruptionError(
				`Persisted PCM uses unsupported encoding ${String(record.encoding)}.`,
				'PCM_RECORD_ENCODING',
			);
		}
		throwIfAborted(signal);
		return {
			index: record.index as number,
			frames,
			channels: ownsDecodedPayload ? unpackOwnedPlanarFloat32(rawPayload, frames, channelCount)
				: unpackPlanarFloat32(rawPayload, frames, channelCount),
		};
	}

	closeOwnedCodec(): void {
		if (!this.#ownsCodec) return;
		this.#codec?.close?.();
		this.#codec = null;
		this.#circuitOpen = false;
		this.#checksumUnavailable = false;
	}

	async #checksum(payload: ArrayBuffer, options: {
		readonly frames: number;
		readonly channelCount: number;
		readonly sampleRate: number;
		readonly priority: string;
		readonly signal?: AbortSignal;
		readonly pcmCrc32?: number;
	}): Promise<{ readonly payload: ArrayBuffer; readonly pcmCrc32: number; readonly owned: boolean }> {
		throwIfAborted(options.signal);
		if (payload.byteLength > 4_096 && !this.#checksumUnavailable
			&& (this.#codec instanceof WavPackCodecClient || (this.#ownsCodec && typeof Worker === 'function'))) {
			let codec: PcmCodec | undefined;
			try {
				codec = this.#codecInstance();
				if (codec instanceof WavPackCodecClient) {
					const result = await codec.checksum(payload, options) as CodecResult;
					const checksum = Number(result.pcmCrc32);
					if (pcmPayloadByteLength(result.payload) !== payload.byteLength || result.payload === payload
						|| !isSafeIntegerInRange(checksum, 0, 0xffffffff)
						|| options.pcmCrc32 !== undefined && checksum !== options.pcmCrc32) {
						throw new Error('The PCM checksum worker returned an invalid result.');
					}
					throwIfAborted(options.signal);
					return { payload: exactBuffer(result.payload), pcmCrc32: checksum, owned: true };
				}
			} catch (error) {
				throwIfCodecCancelled(error, options.signal);
				if ((!codec || codec === this.#codec)
					&& !(error instanceof PcmStorageCorruptionError) && !isRetryableCodecFailure(error)) {
					this.#checksumUnavailable = true;
				}
			}
		}
		throwIfAborted(options.signal);
		const checksum = crc32(payload);
		if (options.pcmCrc32 !== undefined && checksum !== options.pcmCrc32) {
			throw new PcmStorageCorruptionError('Raw persisted PCM failed its CRC-32.', 'PCM_CRC_MISMATCH');
		}
		return { payload, pcmCrc32: checksum, owned: false };
	}

	#codecInstance(): PcmCodec {
		if (!this.#codec) this.#codec = this.#codecFactory();
		if (!this.#codec?.encode || !this.#codec?.decode) {
			throw new TypeError('pcmCodec must provide encode() and decode() methods.');
		}
		return this.#codec;
	}
}

function rawEncodedPcm(payload: ArrayBuffer, pcmCrc32: number): EncodedPcm {
	return {
		encoding: PCM_ENCODING_RAW_F32LE, payload, pcmCrc32,
		uncompressedBytes: payload.byteLength, storedBytes: payload.byteLength,
	};
}

function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	const reason = signal.reason;
	if (reason !== undefined) throw reason;
	const error = new Error('Audio source loading was cancelled.');
	error.name = 'AbortError';
	throw error;
}

function throwIfCodecCancelled(error: unknown, signal?: AbortSignal): void {
	const reason = signal?.aborted ? signal.reason : undefined;
	if (reason !== undefined && Object.is(error, reason)) throw error;
	if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError') throw error;
}

function isRetryableCodecFailure(error: unknown): boolean {
	return error instanceof WorkerRequestTimeoutError || error instanceof SourceReadConnectionError
		|| wavPackBackendRetryability(error) === true;
}

function errorCode(error: unknown): string | null {
	if (!error || typeof error !== 'object' || !('code' in error)) return null;
	return typeof error.code === 'string' ? error.code : null;
}

function exactBuffer(input: unknown): ArrayBuffer {
	return exactArrayBuffer(input) as ArrayBuffer;
}
