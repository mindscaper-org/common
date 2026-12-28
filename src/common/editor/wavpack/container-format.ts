/* SPDX-License-Identifier: AGPL-3.0-only */

import { PcmStorageCorruptionError } from './pcm.js';

export const PCM_CONTAINER_STORAGE_TYPE = 'opfs-pcm-v1';
export const PCM_CONTAINER_EXTENSION = '.scpcm';
export const PCM_CONTAINER_HEADER_BYTES = 32;
export const PCM_CONTAINER_INDEX_ENTRY_BYTES = 24;
export const PCM_CONTAINER_FOOTER_BYTES = 32;
export const PCM_CONTAINER_VERSION = 1;
export const PCM_CONTAINER_SAMPLE_FORMAT_FLOAT32_LE = 1;
export const PCM_CONTAINER_CODEC_RAW = 0;
export const PCM_CONTAINER_CODEC_WAVPACK = 1;
export const HEADER_MAGIC = 'SSPCMWV1';
export const FOOTER_MAGIC = 'SSPCMIDX';

export interface PcmContainerFile {
	readonly size: number;
	slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export async function readPcmContainerRange(
	file: PcmContainerFile, start: number, end: number, signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
	throwIfPcmContainerAborted(signal);
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(file.size)
		|| start < 0 || end < start || end > file.size) {
		throw pcmContainerCorruption('PCM container read is outside file bounds.', 'PCM_CONTAINER_READ_BOUNDS');
	}
	const buffer = await file.slice(start, end).arrayBuffer();
	throwIfPcmContainerAborted(signal);
	if (buffer.byteLength !== end - start) {
		throw pcmContainerCorruption('PCM container is truncated.', 'PCM_CONTAINER_TRUNCATED');
	}
	return new Uint8Array(buffer);
}

export function pcmContainerCorruption(message: string, code: string, cause?: unknown): PcmStorageCorruptionError {
	return new PcmStorageCorruptionError(message, code, cause ? { cause } : undefined);
}

export function throwIfPcmContainerAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	const reason: unknown = signal.reason;
	if (reason !== undefined) throw reason;
	const error = new Error('PCM container work was cancelled.');
	error.name = 'AbortError';
	throw error;
}
