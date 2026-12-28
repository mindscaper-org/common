/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	PCM_ENCODING_RAW_F32LE, PCM_ENCODING_WAVPACK_F32_V1, crc32, exactArrayBuffer,
	maximumWavPackPayloadBytes, minimumWavPackSavings, pcmPayloadByteLength,
} from '../wavpack/pcm.js';

export interface CodecResult {
	readonly encoding?: unknown;
	readonly payload?: unknown;
	readonly pcmCrc32?: unknown;
}

export interface PcmCodec {
	encode(input: ArrayBuffer, options: Record<string, unknown>): Promise<CodecResult>;
	decode(input: ArrayBuffer, options: Record<string, unknown>): Promise<CodecResult>;
	close?(): void;
}

export interface EncodedPcm {
	readonly encoding: string;
	readonly payload: ArrayBuffer;
	readonly pcmCrc32: number;
	readonly uncompressedBytes: number;
	readonly storedBytes: number;
}

/** Check codec output before any compressed or raw packet can become durable. */
export async function admitWavPackEncoding(
	codec: PcmCodec,
	rawPayload: ArrayBuffer,
	encoded: CodecResult,
	{ frames, channelCount, sampleRate, priority, signal, pcmCrc32, requireWavPack }: Readonly<{
		frames: number; channelCount: number; sampleRate: number; priority: string;
		signal?: AbortSignal; pcmCrc32: number; requireWavPack: boolean;
	}>,
): Promise<EncodedPcm | null> {
	const rawBytes = rawPayload.byteLength;
	const encoding = encoded?.encoding;
	const output = encoded?.payload;
	const byteLength = pcmPayloadByteLength(output);
	const resultCrc32 = Number(encoded?.pcmCrc32 ?? pcmCrc32) >>> 0;
	if (resultCrc32 !== pcmCrc32) throw new Error('PCM codec returned an unexpected source CRC-32.');
	if (encoding === PCM_ENCODING_WAVPACK_F32_V1) {
		const minimumSavings = minimumWavPackSavings(rawBytes);
		const maximumPayloadBytes = requireWavPack ? maximumWavPackPayloadBytes(frames, channelCount) : rawBytes - minimumSavings;
		if (!byteLength || byteLength > maximumPayloadBytes) {
			if (requireWavPack) throw new RangeError('Required WavPack payload exceeds its PCM packet capacity.');
			return null;
		}
		const payload = exactArrayBuffer(output) as ArrayBuffer;
		if (requireWavPack) {
			const decoded = await codec.decode(payload.slice(0), {
				encoding, frames, channelCount, sampleRate, pcmCrc32, priority, signal, transferInput: true,
			});
			const verified = decoded?.payload;
			const actualBits = pcmPayloadByteLength(verified) === rawBytes
				? new Uint32Array(exactArrayBuffer(verified) as ArrayBuffer) : null;
			const expectedBits = new Uint32Array(rawPayload);
			if (!actualBits || expectedBits.some((word, index) => word !== actualBits[index])) {
				throw new Error('Required WavPack PCM did not preserve its exact source sample bits.');
			}
			signal?.throwIfAborted();
		}
		return {
			encoding,
			payload,
			pcmCrc32,
			uncompressedBytes: rawBytes,
			storedBytes: payload.byteLength,
		};
	}
	if (encoding === PCM_ENCODING_RAW_F32LE) {
		if (requireWavPack) throw new Error('Required WavPack encoding returned a raw fallback.');
		const payload = byteLength === rawBytes ? exactArrayBuffer(output) as ArrayBuffer : null;
		if (payload?.byteLength !== rawBytes || crc32(payload) !== pcmCrc32) {
			throw new Error('PCM codec returned invalid raw fallback data.');
		}
		return {
			encoding,
			payload,
			pcmCrc32,
			uncompressedBytes: rawBytes,
			storedBytes: rawBytes,
		};
	}
	throw new Error(`PCM codec returned unsupported encoding ${String(encoding)}.`);
}
