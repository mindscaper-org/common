/* SPDX-License-Identifier: AGPL-3.0-only */

import {
	PCM_ENCODING_RAW_F32LE,
	PCM_ENCODING_WAVPACK_F32_V1,
	crc32,
	exactArrayBuffer,
	normalizePcmSampleRate,
	pcmPayloadByteLength,
	pcmRawByteLength,
	maximumWavPackPayloadBytes,
	validatePcmGeometry,
	WAVPACK_PCM_MAXIMUM_ENCODED_BYTES,
} from './pcm.js';

import {
	FOOTER_MAGIC, HEADER_MAGIC, PCM_CONTAINER_CODEC_RAW, PCM_CONTAINER_CODEC_WAVPACK,
	PCM_CONTAINER_FOOTER_BYTES, PCM_CONTAINER_HEADER_BYTES, PCM_CONTAINER_INDEX_ENTRY_BYTES,
	PCM_CONTAINER_SAMPLE_FORMAT_FLOAT32_LE, PCM_CONTAINER_VERSION, pcmContainerCorruption as corruption,
	readPcmContainerRange, throwIfPcmContainerAborted,
} from './container-format.ts';

export {
	PCM_CONTAINER_CODEC_RAW, PCM_CONTAINER_CODEC_WAVPACK, PCM_CONTAINER_EXTENSION, PCM_CONTAINER_FOOTER_BYTES,
	PCM_CONTAINER_HEADER_BYTES, PCM_CONTAINER_INDEX_ENTRY_BYTES, PCM_CONTAINER_SAMPLE_FORMAT_FLOAT32_LE,
	PCM_CONTAINER_STORAGE_TYPE, PCM_CONTAINER_VERSION,
} from './container-format.ts';

export class PcmContainerWriter {
	#tail = Promise.resolve();
	#headerWrite = null;
	#appendFailure = null;

	/**
	 * @param {{ write(input: ArrayBuffer | ArrayBufferView<ArrayBuffer>): Promise<unknown>; close(): Promise<unknown>; abort?(reason?: unknown): Promise<unknown> }} writable
	 * @param {{ channelCount?: number; sampleRate?: number; chunkFrames?: number; flags?: number }} [options]
	 */
	constructor(writable, {
		channelCount,
		sampleRate,
		chunkFrames,
		flags = 0,
	} = {}) {
		if (!writable?.write || !writable?.close) {
			throw new TypeError('A writable OPFS stream is required.');
		}
		const geometry = validatePcmGeometry(Math.max(1, Number(chunkFrames) || 1), channelCount);
		this.writable = writable;
		this.channelCount = geometry.channelCount;
		this.sampleRate = normalizePcmSampleRate(sampleRate);
		this.chunkFrames = geometry.frames;
		this.flags = unsigned32(flags, 'container flags');
		this.entries = [];
		this.offset = PCM_CONTAINER_HEADER_BYTES;
		this.closed = false;
		this.finalization = null;
		this.writableReleased = false;
		this.uncompressedBytes = 0;
		this.storedBytes = 0;
		this.wavpackChunkCount = 0;
		this.rawChunkCount = 0;
	}

	/** @param {{ encoding?: string; payload?: ArrayBuffer | ArrayBufferView<ArrayBuffer>; frames?: number; pcmCrc32?: number; flags?: number }} [chunk] */
	write(chunk = {}) {
		if (this.closed) return Promise.reject(new Error('The PCM container writer is closed.'));
		const writing = this.#tail.then(() => this.#append(chunk));
		this.#tail = writing.then(() => undefined, () => undefined);
		return writing;
	}

	settleWrites() {
		return this.#tail;
	}

	/** @param {NonNullable<Parameters<PcmContainerWriter['write']>[0]>} chunk */
	async #append({ encoding, payload: input, frames, pcmCrc32, flags = 0 }) {
		if (this.#appendFailure) throw this.#appendFailure.error;
		if (this.entries.length > 0 && this.entries.at(-1).frames !== this.chunkFrames) {
			throw new RangeError('A short PCM container chunk can only be the final chunk.');
		}
		const geometry = validatePcmGeometry(frames, this.channelCount);
		if (geometry.frames > this.chunkFrames) {
			throw new RangeError('A PCM container chunk exceeds its nominal frame size.');
		}
		const length = pcmPayloadByteLength(input);
		const rawBytes = pcmRawByteLength(geometry.frames, this.channelCount);
		const codec = encodingToContainerCodec(encoding);
		if ((codec === PCM_CONTAINER_CODEC_RAW && length !== rawBytes)
			|| (codec === PCM_CONTAINER_CODEC_WAVPACK
				&& (!length || length > maximumWavPackPayloadBytes(geometry.frames, this.channelCount)))) {
			throw new RangeError('A PCM container payload has invalid bounded geometry.');
		}
		const entry = Object.freeze({
			offset: this.offset,
			length,
			frames: geometry.frames,
			codec,
			flags: unsigned8(flags, 'chunk flags'),
			pcmCrc32: unsigned32(pcmCrc32, 'PCM CRC-32'),
		});
		const payload = exactArrayBuffer(input);
		try {
			await this.#writeHeader();
			await this.writable.write(payload);
		} catch (error) {
			// A failed write may have moved the file position. Only disposal is safe.
			this.#appendFailure = { error };
			throw error;
		}
		this.entries.push(entry);
		this.offset += payload.byteLength;
		this.uncompressedBytes += rawBytes;
		this.storedBytes += payload.byteLength;
		if (codec === PCM_CONTAINER_CODEC_WAVPACK) this.wavpackChunkCount += 1;
		else this.rawChunkCount += 1;
	}

	close() {
		this.closed = true;
		return this.finalization ??= this.#finalize();
	}

	#writeHeader() {
		return this.#headerWrite ??= this.writable.write(createPcmContainerHeader(this));
	}

	async #finalize() {
		try {
			await this.#tail;
			if (this.#appendFailure) throw this.#appendFailure.error;
			await this.#writeHeader();
			const indexOffset = this.offset;
			const index = createPcmContainerIndex(this.entries);
			const footer = createPcmContainerFooter({
				chunkCount: this.entries.length,
				indexOffset,
				indexCrc32: crc32(index),
			});
			await this.writable.write(index);
			await this.writable.write(footer);
			await this.writable.close();
			this.writableReleased = true;
			return this.statistics();
		} catch (error) {
			try {
				if (typeof this.writable.abort === 'function') await this.writable.abort(error);
				else await this.writable.close();
				this.writableReleased = true;
			} catch { /* Best-effort release; preserve the finalization failure. */ }
			throw error;
		}
	}

	statistics() {
		return compressionStatistics({
			uncompressedBytes: this.uncompressedBytes,
			storedBytes: this.storedBytes,
			wavpackChunkCount: this.wavpackChunkCount,
			rawChunkCount: this.rawChunkCount,
		});
	}
}

export function createPcmContainerHeader({
	channelCount,
	sampleRate,
	chunkFrames,
	flags = 0,
} = {}) {
	const geometry = validatePcmGeometry(chunkFrames, channelCount);
	const normalizedSampleRate = normalizePcmSampleRate(sampleRate);
	const bytes = new Uint8Array(PCM_CONTAINER_HEADER_BYTES);
	writeAscii(bytes, 0, HEADER_MAGIC);
	const view = new DataView(bytes.buffer);
	view.setUint16(8, PCM_CONTAINER_VERSION, true);
	view.setUint16(10, PCM_CONTAINER_HEADER_BYTES, true);
	view.setUint16(12, geometry.channelCount, true);
	view.setUint16(14, PCM_CONTAINER_SAMPLE_FORMAT_FLOAT32_LE, true);
	view.setUint32(16, normalizedSampleRate, true);
	view.setUint32(20, geometry.frames, true);
	view.setUint32(24, unsigned32(flags, 'container flags'), true);
	view.setUint32(28, crc32(bytes.subarray(0, 28)), true);
	return bytes;
}

export function createPcmContainerIndex(entries) {
	if (!Array.isArray(entries)) throw new TypeError('PCM container index entries are required.');
	const byteLength = entries.length * PCM_CONTAINER_INDEX_ENTRY_BYTES;
	if (!Number.isSafeInteger(byteLength)) throw new RangeError('PCM container index is too large.');
	const bytes = new Uint8Array(byteLength);
	const view = new DataView(bytes.buffer);
	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];
		const offset = index * PCM_CONTAINER_INDEX_ENTRY_BYTES;
		setSafeUint64(view, offset, entry.offset, 'payload offset');
		view.setUint32(offset + 8, unsigned32(entry.length, 'payload length'), true);
		view.setUint32(offset + 12, unsigned32(entry.frames, 'frame count'), true);
		view.setUint8(offset + 16, unsigned8(entry.codec, 'codec'));
		view.setUint8(offset + 17, unsigned8(entry.flags ?? 0, 'chunk flags'));
		view.setUint16(offset + 18, 0, true);
		view.setUint32(offset + 20, unsigned32(entry.pcmCrc32, 'PCM CRC-32'), true);
	}
	return bytes;
}

export function createPcmContainerFooter({
	chunkCount,
	indexOffset,
	indexCrc32,
} = {}) {
	const bytes = new Uint8Array(PCM_CONTAINER_FOOTER_BYTES);
	writeAscii(bytes, 0, FOOTER_MAGIC);
	const view = new DataView(bytes.buffer);
	view.setUint16(8, PCM_CONTAINER_VERSION, true);
	view.setUint16(10, PCM_CONTAINER_INDEX_ENTRY_BYTES, true);
	view.setUint32(12, unsigned32(chunkCount, 'chunk count'), true);
	setSafeUint64(view, 16, indexOffset, 'index offset');
	view.setUint32(24, unsigned32(indexCrc32, 'index CRC-32'), true);
	view.setUint32(28, crc32(bytes.subarray(0, 28)), true);
	return bytes;
}

/** @param {import('./container-format.js').PcmContainerFile} file
 * @param {Parameters<typeof import('./container-index.js').parsePcmContainerIndex>[1]} [options] */
export async function parsePcmContainerIndex(file, options) {
	return (await import('./container-index.ts')).parsePcmContainerIndex(file, options);
}

/**
 * @param {import('./container-format.js').PcmContainerFile} file
 * @param {{ offset: number; length: number }} entry
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function readPcmContainerPayload(file, entry, { signal } = {}) {
	throwIfPcmContainerAborted(signal);
	if (!Number.isSafeInteger(entry?.offset) || entry.offset < PCM_CONTAINER_HEADER_BYTES
		|| !Number.isSafeInteger(entry.length) || entry.length < 1 || entry.length > WAVPACK_PCM_MAXIMUM_ENCODED_BYTES) {
		throw corruption('PCM container index entry is invalid.', 'PCM_CONTAINER_INDEX_BOUNDS');
	}
	const end = entry.offset + entry.length;
	if (end > file.size - PCM_CONTAINER_FOOTER_BYTES) {
		throw corruption('PCM container read is outside file bounds.', 'PCM_CONTAINER_READ_BOUNDS');
	}
	return readPcmContainerRange(file, entry.offset, end, signal);
}

export function containerCodecToEncoding(codec) {
	if (codec === PCM_CONTAINER_CODEC_RAW) return PCM_ENCODING_RAW_F32LE;
	if (codec === PCM_CONTAINER_CODEC_WAVPACK) return PCM_ENCODING_WAVPACK_F32_V1;
	throw corruption(`PCM container declares unsupported codec ${codec}.`, 'PCM_CONTAINER_CODEC');
}

export function encodingToContainerCodec(encoding) {
	if (encoding === PCM_ENCODING_RAW_F32LE) return PCM_CONTAINER_CODEC_RAW;
	if (encoding === PCM_ENCODING_WAVPACK_F32_V1) return PCM_CONTAINER_CODEC_WAVPACK;
	throw new TypeError(`Unsupported persistent PCM encoding: ${encoding}.`);
}

export function compressionStatistics({
	uncompressedBytes = 0,
	storedBytes = 0,
	wavpackChunkCount = 0,
	rawChunkCount = 0,
} = {}) {
	const raw = nonNegativeSafeInteger(uncompressedBytes, 'uncompressed byte count');
	const stored = nonNegativeSafeInteger(storedBytes, 'stored byte count');
	return Object.freeze({
		uncompressedBytes: raw,
		storedBytes: stored,
		wavpackChunkCount: nonNegativeSafeInteger(wavpackChunkCount, 'WavPack chunk count'),
		rawChunkCount: nonNegativeSafeInteger(rawChunkCount, 'raw chunk count'),
		compressionRatio: raw ? stored / raw : 1,
	});
}

function writeAscii(target, offset, value) {
	for (let index = 0; index < value.length; index += 1) {
		target[offset + index] = value.charCodeAt(index);
	}
}

function setSafeUint64(view, offset, value, name) {
	const normalized = nonNegativeSafeInteger(value, name);
	view.setBigUint64(offset, BigInt(normalized), true);
}

function unsigned32(value, name) {
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < 0 || number > 0xffffffff) {
		throw new RangeError(`${name} must be an unsigned 32-bit integer.`);
	}
	return number;
}

function unsigned8(value, name) {
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < 0 || number > 0xff) {
		throw new RangeError(`${name} must be an unsigned 8-bit integer.`);
	}
	return number;
}

function nonNegativeSafeInteger(value, name) {
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < 0) {
		throw new RangeError(`${name} must be a non-negative safe integer.`);
	}
	return number;
}
