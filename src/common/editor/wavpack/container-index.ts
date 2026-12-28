/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	FOOTER_MAGIC, HEADER_MAGIC, PCM_CONTAINER_CODEC_RAW, PCM_CONTAINER_CODEC_WAVPACK,
	PCM_CONTAINER_FOOTER_BYTES, PCM_CONTAINER_HEADER_BYTES, PCM_CONTAINER_INDEX_ENTRY_BYTES,
	PCM_CONTAINER_SAMPLE_FORMAT_FLOAT32_LE, PCM_CONTAINER_VERSION, pcmContainerCorruption as corruption,
	readPcmContainerRange, throwIfPcmContainerAborted, type PcmContainerFile,
} from './container-format.ts';
import { crc32, maximumWavPackPayloadBytes, normalizePcmSampleRate, validatePcmGeometry } from './pcm.js';

const INDEX_PAGE_BYTES = 32_768 * PCM_CONTAINER_INDEX_ENTRY_BYTES;

export interface PcmContainerExpectation {
	readonly expectedChannelCount?: unknown;
	readonly expectedSampleRate?: unknown;
	readonly expectedChunkFrames?: unknown;
	readonly expectedChunkCount?: unknown;
	readonly expectedFrameCount?: unknown;
}

type ContainerHeader = Awaited<ReturnType<typeof readPcmContainerHeader>>;
type ContainerLayout = Awaited<ReturnType<typeof readPcmContainerLayout>>;
export type PcmContainerIndex = Awaited<ReturnType<typeof readPcmContainerEntries>>;

interface Entry {
	readonly index: number;
	readonly offset: number;
	readonly length: number;
	readonly frames: number;
	readonly codec: number;
	readonly flags: number;
	readonly pcmCrc32: number;
}

export async function parsePcmContainerIndex(
	file: PcmContainerFile, options: PcmContainerExpectation & { readonly signal?: AbortSignal } = {},
): Promise<PcmContainerIndex> {
	const { signal } = options;
	const header = await readPcmContainerHeader(file, signal);
	assertPcmContainerHeader(header, options);
	const layout = await readPcmContainerLayout(file, header, signal);
	assertPcmContainerLayout(layout, options);
	const index = await readPcmContainerEntries(file, layout, signal);
	assertPcmContainerFrameCount(index, options);
	return index;
}

export async function readPcmContainerHeader(file: PcmContainerFile, signal?: AbortSignal) {
	if (typeof file?.slice !== 'function' || !Number.isSafeInteger(file.size)) {
		throw new TypeError('A File or Blob snapshot is required.');
	}
	throwIfPcmContainerAborted(signal);
	if (file.size < PCM_CONTAINER_HEADER_BYTES + PCM_CONTAINER_FOOTER_BYTES) {
		throw corruption('The PCM container is truncated.', 'PCM_CONTAINER_TRUNCATED');
	}
	const bytes = await readPcmContainerRange(file, 0, PCM_CONTAINER_HEADER_BYTES, signal);
	const view = containerRecordView(bytes, HEADER_MAGIC, 'header', 'PCM_CONTAINER_HEADER');
	if (view.getUint16(10, true) !== PCM_CONTAINER_HEADER_BYTES
		|| view.getUint16(14, true) !== PCM_CONTAINER_SAMPLE_FORMAT_FLOAT32_LE) {
		throw corruption('PCM container header is invalid.', 'PCM_CONTAINER_HEADER');
	}
	const channelCount = view.getUint16(12, true);
	const sampleRate = view.getUint32(16, true);
	const chunkFrames = view.getUint32(20, true);
	try {
		validatePcmGeometry(chunkFrames, channelCount);
		normalizePcmSampleRate(sampleRate);
	} catch (error) {
		throw corruption('PCM container header geometry is invalid.', 'PCM_CONTAINER_GEOMETRY', error);
	}
	return Object.freeze({
		version: PCM_CONTAINER_VERSION,
		channelCount,
		sampleRate,
		sampleFormat: PCM_CONTAINER_SAMPLE_FORMAT_FLOAT32_LE,
		chunkFrames,
		flags: view.getUint32(24, true),
	});
}

export function assertPcmContainerHeader(header: ContainerHeader, expected: PcmContainerExpectation): void {
	assertContainerField(header.channelCount, expected.expectedChannelCount, 'channel count');
	assertContainerField(header.sampleRate, expected.expectedSampleRate, 'sample rate');
	assertContainerField(header.chunkFrames, expected.expectedChunkFrames, 'chunk size');
}

export async function readPcmContainerLayout(file: PcmContainerFile, header: ContainerHeader, signal?: AbortSignal) {
	const footerOffset = file.size - PCM_CONTAINER_FOOTER_BYTES;
	const bytes = await readPcmContainerRange(file, footerOffset, file.size, signal);
	const view = containerRecordView(bytes, FOOTER_MAGIC, 'footer', 'PCM_CONTAINER_FOOTER');
	if (view.getUint16(10, true) !== PCM_CONTAINER_INDEX_ENTRY_BYTES) {
		throw corruption('PCM container footer is invalid.', 'PCM_CONTAINER_FOOTER');
	}
	const chunkCount = view.getUint32(12, true);
	const indexOffset = getSafeOffset(view, 16, 'index offset');
	const payloadBytes = indexOffset - PCM_CONTAINER_HEADER_BYTES;
	const maximumPacketBytes = maximumWavPackPayloadBytes(header.chunkFrames, header.channelCount);
	if (footerOffset - indexOffset !== chunkCount * PCM_CONTAINER_INDEX_ENTRY_BYTES
		|| payloadBytes < chunkCount || payloadBytes > chunkCount * maximumPacketBytes) {
		throw corruption('PCM container index bounds are invalid.', 'PCM_CONTAINER_INDEX_BOUNDS');
	}
	return Object.freeze({
		...header, chunkCount, indexOffset, indexCrc32: view.getUint32(24, true), fileSize: file.size,
	});
}

export function assertPcmContainerLayout(layout: ContainerLayout, expected: PcmContainerExpectation): void {
	assertContainerField(layout.chunkCount, expected.expectedChunkCount, 'chunk count');
	if (expected.expectedFrameCount == null) return;
	const frames = Number(expected.expectedFrameCount);
	if (!Number.isSafeInteger(frames) || frames < 0 || Math.ceil(frames / layout.chunkFrames) !== layout.chunkCount) {
		throw corruption('PCM container frame count does not match source metadata.', 'PCM_CONTAINER_GEOMETRY');
	}
}

export function assertPcmContainerFrameCount(index: PcmContainerIndex, expected: PcmContainerExpectation): void {
	assertContainerField(index.frameCount, expected.expectedFrameCount, 'frame count');
}

export async function readPcmContainerEntries(file: PcmContainerFile, layout: ContainerLayout, signal?: AbortSignal) {
	const indexEnd = layout.fileSize - PCM_CONTAINER_FOOTER_BYTES;
	const entries: Entry[] = [];
	let checksum = 0;
	let invalidEntry: { readonly error: unknown } | undefined;
	throwIfPcmContainerAborted(signal);
	for (let offset = layout.indexOffset; offset < indexEnd; offset += INDEX_PAGE_BYTES) {
		const bytes = await readPcmContainerRange(file, offset, Math.min(offset + INDEX_PAGE_BYTES, indexEnd), signal);
		checksum = crc32(bytes, checksum);
		// The stored checksum takes precedence over any semantic error in its entries.
		if (!invalidEntry) {
			try { appendEntries(entries, bytes, layout); }
			catch (error) { invalidEntry = { error }; }
		}
	}
	if (checksum !== layout.indexCrc32) {
		throw corruption('PCM container index failed its CRC-32.', 'PCM_CONTAINER_INDEX_CRC');
	}
	if (invalidEntry) throw invalidEntry.error;
	const last = entries.at(-1);
	if (endOfEntry(last) !== layout.indexOffset) {
		throw corruption('PCM container payload region is not contiguous.', 'PCM_CONTAINER_INDEX_BOUNDS');
	}
	// The parser requires a full nominal packet before the final packet.
	const frameCount = last ? last.index * layout.chunkFrames + last.frames : 0;
	return Object.freeze({ ...layout, frameCount, entries: Object.freeze(entries) });
}

function appendEntries(entries: Entry[], bytes: Uint8Array, layout: ContainerLayout): void {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let expectedOffset = endOfEntry(entries.at(-1));
	const channelBytes = layout.channelCount * Float32Array.BYTES_PER_ELEMENT;
	for (let at = 0; at < bytes.byteLength; at += PCM_CONTAINER_INDEX_ENTRY_BYTES) {
		const offset = getSafeOffset(view, at, 'payload offset');
		const length = view.getUint32(at + 8, true);
		const frames = view.getUint32(at + 12, true);
		const codec = view.getUint8(at + 16);
		const index = entries.length;
		if (!frames || frames > layout.chunkFrames || (index + 1 < layout.chunkCount && frames !== layout.chunkFrames)) {
			throw corruption('PCM container chunk geometry is noncanonical.', 'PCM_CONTAINER_GEOMETRY');
		}
		if (view.getUint16(at + 18, true) !== 0 || offset !== expectedOffset || !length
			|| offset + length > layout.indexOffset
			|| (codec === PCM_CONTAINER_CODEC_RAW && length !== frames * channelBytes)
			|| (codec === PCM_CONTAINER_CODEC_WAVPACK && length > maximumWavPackPayloadBytes(frames, layout.channelCount))
			|| (codec !== PCM_CONTAINER_CODEC_RAW && codec !== PCM_CONTAINER_CODEC_WAVPACK)) {
			throw corruption('PCM container index entry is invalid.', 'PCM_CONTAINER_INDEX_ENTRY');
		}
		entries.push(Object.freeze({
			index, offset, length, frames, codec, flags: view.getUint8(at + 17), pcmCrc32: view.getUint32(at + 20, true),
		}));
		expectedOffset = offset + length;
	}
}

function endOfEntry(entry?: Entry): number {
	return entry ? entry.offset + entry.length : PCM_CONTAINER_HEADER_BYTES;
}

function containerRecordView(
	bytes: Uint8Array<ArrayBuffer>, magic: string, label: string, code: string,
): DataView<ArrayBuffer> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const actualMagic = String.fromCharCode(...bytes.subarray(0, 8));
	if (actualMagic !== magic) throw corruption(`PCM container ${label} magic is invalid.`, code);
	if (view.getUint16(8, true) !== PCM_CONTAINER_VERSION || view.getUint32(28, true) !== crc32(bytes.subarray(0, 28))) {
		throw corruption(`PCM container ${label} is invalid.`, code);
	}
	return view;
}

function getSafeOffset(view: DataView, at: number, label: string): number {
	const value = view.getBigUint64(at, true);
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw corruption(`PCM container ${label} exceeds safe browser bounds.`, 'PCM_CONTAINER_INDEX_BOUNDS');
	}
	return Number(value);
}

function assertContainerField(actual: number, expected: unknown, field: string): void {
	if (expected != null && actual !== Number(expected)) {
		throw corruption(`PCM container ${field} does not match source metadata.`, 'PCM_CONTAINER_GEOMETRY');
	}
}
