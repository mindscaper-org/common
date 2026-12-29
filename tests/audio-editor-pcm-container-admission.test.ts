/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlobLike } from '../src/common/editor/storage/media-records.ts';
import {
	createPcmContainerFooter, createPcmContainerHeader, createPcmContainerIndex,
	parsePcmContainerIndex, readPcmContainerPayload,
	PCM_CONTAINER_CODEC_RAW, PCM_CONTAINER_FOOTER_BYTES, PCM_CONTAINER_HEADER_BYTES,
} from '../src/common/editor/wavpack/container.js';
import {
	crc32, maximumWavPackPayloadBytes, unpackOwnedPlanarFloat32, unpackPlanarFloat32,
	WAVPACK_PCM_MAXIMUM_ENCODED_BYTES,
} from '../src/common/editor/wavpack/pcm.js';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const shape = { channelCount: 1, sampleRate: 48_000, chunkFrames: 2 };
const header = createPcmContainerHeader({ ...shape, flags: 0 });
const emptyFooter = createPcmContainerFooter({ chunkCount: 0, indexOffset: header.byteLength, indexCrc32: 0 });

function watch(file: Blob, maximumSliceBytes = Infinity) {
	const reads: [start: number, length: number][] = [];
	const snapshot: BlobLike = {
		size: file.size,
		slice(start = 0, end = file.size) {
			reads.push([start, end - start]);
			assert.ok(end - start <= maximumSliceBytes, 'The storage adapter refuses unbounded ranges.');
			return file.slice(start, end);
		},
		arrayBuffer() { throw new Error('A container snapshot must use bounded ranges.'); },
	};
	return { snapshot, reads };
}

test('invalid headers and mismatched source header facts refuse the footer read', async () => {
	const invalidHeader = header.slice();
	invalidHeader[0] ^= 1;
	const invalid = watch(new Blob([invalidHeader, emptyFooter]));
	await assert.rejects(parsePcmContainerIndex(invalid.snapshot), { code: 'PCM_CONTAINER_HEADER' });
	assert.deepEqual(invalid.reads, [[0, PCM_CONTAINER_HEADER_BYTES]]);

	for (const expected of [{ expectedChannelCount: 2 }, { expectedSampleRate: 44_100 }, { expectedChunkFrames: 1 }]) {
		const valid = watch(new Blob([header, emptyFooter]));
		await assert.rejects(parsePcmContainerIndex(valid.snapshot, expected), { code: 'PCM_CONTAINER_GEOMETRY' });
		assert.deepEqual(valid.reads, [[0, PCM_CONTAINER_HEADER_BYTES]]);
	}
});

function impossibleLayout(payloadBytes: number, chunkCount: number) {
	const indexOffset = PCM_CONTAINER_HEADER_BYTES + payloadBytes;
	const index = new Uint8Array(chunkCount * 24);
	const footer = createPcmContainerFooter({ chunkCount, indexOffset, indexCrc32: crc32(index) });
	return watch(new Blob([header, new Uint8Array(payloadBytes), index, footer]));
}

test('a container rejects impossible frame counts and physical payload lengths before fetching its index', async () => {
	const frameMismatch = impossibleLayout(8, 2);
	await assert.rejects(parsePcmContainerIndex(frameMismatch.snapshot, { expectedFrameCount: 2 }),
		{ code: 'PCM_CONTAINER_GEOMETRY' });
	assert.equal(frameMismatch.reads.length, 2);

	for (const [payloadBytes, chunkCount] of [
		[63, 64], [1, 0], [maximumWavPackPayloadBytes(shape.chunkFrames, shape.channelCount) + 1, 1],
	]) {
		const { snapshot, reads } = impossibleLayout(payloadBytes, chunkCount);
		await assert.rejects(parsePcmContainerIndex(snapshot), { code: 'PCM_CONTAINER_INDEX_BOUNDS' });
		assert.equal(reads.length, 2);
	}
	const empty = watch(new Blob([header, emptyFooter]));
	assert.equal((await parsePcmContainerIndex(empty.snapshot, { expectedFrameCount: 0 })).frameCount, 0);
	assert.equal(empty.reads.length, 2);
});

test('direct PCM payload reads refuse the header, footer, empty ranges, and oversized packets', async () => {
	const size = 2 * WAVPACK_PCM_MAXIMUM_ENCODED_BYTES;
	const snapshot: BlobLike = {
		size,
		slice() { throw new Error('Invalid payload ranges must stay out of storage.'); },
		arrayBuffer() { throw new Error('A container snapshot must use ranges.'); },
	};
	for (const entry of [
		{ offset: 0, length: 4 },
		{ offset: PCM_CONTAINER_HEADER_BYTES, length: 0 },
		{ offset: PCM_CONTAINER_HEADER_BYTES, length: WAVPACK_PCM_MAXIMUM_ENCODED_BYTES + 1 },
		{ offset: size - PCM_CONTAINER_FOOTER_BYTES - 1, length: 2 },
	]) {
		await assert.rejects(readPcmContainerPayload(snapshot, entry), {
			name: 'PcmStorageCorruptionError', code: /PCM_CONTAINER_(?:INDEX|READ)_BOUNDS/u,
		});
	}
	const reason = Object.freeze(new Error('Cancelled before storage'));
	await assert.rejects(readPcmContainerPayload(snapshot, { offset: 0, length: 0 }, { signal: AbortSignal.abort(reason) }),
		(error: unknown) => error === reason);
});

function longContainer(chunkCount: number) {
	const packetBytes = 8;
	const body = new Uint8Array(chunkCount * packetBytes - 4);
	const indexOffset = header.byteLength + body.byteLength;
	const index = createPcmContainerIndex(createFixtureArray(chunkCount, (at) => ({
		offset: header.byteLength + at * packetBytes,
		length: at === chunkCount - 1 ? 4 : packetBytes,
		frames: at === chunkCount - 1 ? 1 : 2,
		codec: PCM_CONTAINER_CODEC_RAW,
		pcmCrc32: 0,
	})));
	const file = (indexCrc32 = crc32(index)): Blob => new Blob([
		header, body, index, createPcmContainerFooter({ chunkCount, indexOffset, indexCrc32 }),
	]);
	return { file, index, indexOffset };
}

test('a large PCM index reads whole bounded pages with exact CRC and final frame geometry', async () => {
	const chunkCount = 50_000;
	const { file, index, indexOffset } = longContainer(chunkCount);
	const tracked = watch(file(), 1024 ** 2);
	const parsed = await parsePcmContainerIndex(tracked.snapshot, { expectedFrameCount: 99_999 });
	assert.deepEqual(parsed.entries.at(-1), {
		index: 49_999, offset: indexOffset - 4, length: 4, frames: 1, codec: PCM_CONTAINER_CODEC_RAW, flags: 0, pcmCrc32: 0,
	});
	const pages = tracked.reads.slice(2);
	assert.ok(pages.length > 1);
	let offset = indexOffset;
	for (const [start, length] of pages) {
		assert.equal(start, offset);
		assert.equal(length % 24, 0);
		offset += length;
	}
	assert.equal(offset, indexOffset + index.byteLength);
});

test('a later index-page CRC mismatch takes precedence over an earlier malformed entry', async () => {
	const { file, index } = longContainer(50_000);
	const expectedCrc = crc32(index);
	index[0] ^= 1;
	index[index.length - 1] ^= 1;
	const invalidCrc = watch(file(expectedCrc), 1024 ** 2);
	await assert.rejects(parsePcmContainerIndex(invalidCrc.snapshot), { code: 'PCM_CONTAINER_INDEX_CRC' });
	const invalidEntry = watch(file(), 1024 ** 2);
	await assert.rejects(parsePcmContainerIndex(invalidEntry.snapshot), { code: 'PCM_CONTAINER_INDEX_ENTRY' });
});

test('cancellation after one accepted index page leaves the following ranges unread', async () => {
	const { file, indexOffset } = longContainer(50_000);
	const snapshot = file();
	const stop = new AbortController();
	const reason = new Error('Cancelled while reading the first index page');
	const ranges: number[] = [];
	const cancelling: BlobLike = {
		size: snapshot.size,
		arrayBuffer() { throw new Error('A container snapshot must use ranges.'); },
		slice(start = 0, end = snapshot.size): BlobLike {
			const slice = snapshot.slice(start, end);
			return {
				size: slice.size, slice: slice.slice.bind(slice),
				async arrayBuffer() {
					if (start === indexOffset) stop.abort(reason);
					ranges.push(end - start);
					return slice.arrayBuffer();
				},
			};
		},
	};
	await assert.rejects(parsePcmContainerIndex(cancelling, { signal: stop.signal }),
		(error: unknown) => error === reason);
	assert.equal(ranges.length, 3);
	assert.ok(ranges[2]! < 50_000 * 24);
});

test('defensive planar unpack copies only the exact byte ranges of unaligned channels', (context) => {
	const backing = new ArrayBuffer(23);
	const payload = new DataView(backing, 3, 16);
	const bits = [0x80000000, 0x7fc01234, 0x00000001, 0xff800000];
	bits.forEach((value, index) => payload.setUint32(index * 4, value, true));
	const lengths: number[] = [];
	const slice = ArrayBuffer.prototype.slice;
	context.mock.method(ArrayBuffer.prototype, 'slice', function (
		this: ArrayBuffer, start?: number, end?: number,
	) {
		const copy = slice.call(this, start, end);
		lengths.push(copy.byteLength);
		return copy;
	});
	const readBits = (channels: Float32Array[]) => channels.flatMap(channel =>
		Array.from(new Uint32Array(channel.buffer, channel.byteOffset, channel.length)));
	const channels = unpackPlanarFloat32(payload, 2, 2);
	assert.deepEqual(readBits(channels), bits);
	assert.deepEqual(lengths, [8, 8]);
	assert.notEqual(channels[0]!.buffer, channels[1]!.buffer);
	channels[0]!.fill(1);
	assert.equal(payload.getUint32(0, true), bits[0]);
	lengths.length = 0;
	const owned = unpackOwnedPlanarFloat32(payload, 2, 2);
	assert.deepEqual(readBits(owned), bits);
	assert.equal(owned[0]!.buffer, owned[1]!.buffer);
	assert.deepEqual(lengths, [16]);
});
