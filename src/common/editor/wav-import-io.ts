/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../foundation/abort-race.ts';
import { dataViewOf } from '../foundation/data-view.ts';

export type WavContainerSignature = 'RIFF' | 'RIFX' | 'RF64' | 'BW64' | null;

interface SliceableFile {
	readonly slice: (start: number, end: number) => unknown;
}

interface BlobSlice {
	readonly arrayBuffer: () => Promise<ArrayBuffer>;
}

export async function inspectWavContainerSignature(
	file: unknown,
	signal?: AbortSignal,
): Promise<WavContainerSignature> {
	signal?.throwIfAborted();
	if (!isSliceableFile(file)) return null;
	try {
		const part = file.slice(0, 12);
		if (!isBlobSlice(part)) return null;
		const buffer = await raceAbortableRead(() => part.arrayBuffer(), signal);
		if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== 12) return null;
		const bytes = new Uint8Array(buffer);
		if (ascii(bytes, 8, 4) !== 'WAVE') return null;
		const signature = ascii(bytes, 0, 4);
		return signature === 'RIFF' || signature === 'RIFX' || signature === 'RF64' || signature === 'BW64'
			? signature
			: null;
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

export function isSliceableFile(value: unknown): value is SliceableFile {
	return typeof value === 'object' && value != null
		&& typeof (value as Readonly<{ slice?: unknown }>).slice === 'function';
}

function isBlobSlice(value: unknown): value is BlobSlice {
	return typeof value === 'object' && value != null
		&& typeof (value as Readonly<{ arrayBuffer?: unknown }>).arrayBuffer === 'function';
}

export async function readBlobBytes(
	blob: Blob,
	start: number,
	end: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	throwIfAborted(signal);
	const part = blob.slice(start, end);
	if (!part || typeof part.arrayBuffer !== 'function') throw new TypeError('Blob slices must provide arrayBuffer().');
	const buffer = await raceAbortableRead(() => part.arrayBuffer(), signal).catch((error: unknown) => {
		throwIfAborted(signal);
		throw error;
	});
	throwIfAborted(signal);
	if (!(buffer instanceof ArrayBuffer)) throw new TypeError('Blob arrayBuffer() must return an ArrayBuffer.');
	const expectedBytes = end - start;
	if (buffer.byteLength !== expectedBytes) throw new Error('A WAV Blob slice returned an unexpected number of bytes.');
	return new Uint8Array(buffer);
}

export function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	if (signal.reason instanceof Error && signal.reason.name === 'AbortError') throw signal.reason;
	const message = typeof signal.reason === 'string'
		? signal.reason
		: signal.reason instanceof Error ? signal.reason.message : 'Incremental WAV decoding was aborted.';
	if (typeof DOMException === 'function') throw new DOMException(message, 'AbortError');
	const error = new Error(message);
	error.name = 'AbortError';
	throw error;
}

export function dataView(bytes: Uint8Array): DataView {
	return dataViewOf(bytes);
}

export function ascii(bytes: Uint8Array, offset: number, length: number): string {
	let value = '';
	for (let index = 0; index < length; index += 1) value += String.fromCharCode(bytes[offset + index]);
	return value;
}

export function printableChunkId(value: string): string {
	return JSON.stringify(value.replace(/[^\x20-\x7e]/gu, '?'));
}
