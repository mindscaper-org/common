/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { OpfsRepository } from '../src/common/editor/storage/opfs-repository.ts';
import type { BlobLike } from '../src/common/editor/storage/media-records.ts';
import { chunkRecord, sourceFixture, sourceRecord } from './helpers/owned-source-read-session-fixture.ts';

test('legacy OPFS random reads materialize one bounded planar payload for every channel', async () => {
	const fixture = legacyFixture();
	const chunk = await fixture.repository.readLegacyChunk(fixture.source, 1);
	assert.deepEqual(chunk.channels.map((channel) => [...channel]), [[0.75], [-0.75], [0.125]]);
	assert.deepEqual(fixture.reads, [[32, 40], [40, 52]]);
	chunk.channels[0][0] = 1;
	assert.deepEqual((await fixture.repository.readLegacyChunk(fixture.source, 1)).channels.map((channel) => [...channel]), [[0.75], [-0.75], [0.125]]);
});

test('legacy OPFS sequential reads coalesce each planar payload independently', async () => {
	const fixture = legacyFixture();
	const chunks = [];
	for await (const chunk of fixture.repository.readLegacyChunks(fixture.source)) chunks.push(chunk);
	assert.deepEqual(chunks.map((chunk) => chunk.frames), [2, 1]);
	assert.deepEqual(chunks[0].channels.map((channel) => [...channel]), [[0.25, 0.5], [-0.25, -0.5], [0, 1]]);
	assert.deepEqual(fixture.reads, [[0, 8], [8, 32], [32, 40], [40, 52]]);
});

test('a legacy seek without chunk geometry reads prior headers without copying prior payloads', async () => {
	const fixture = legacyFixture();
	const source = { ...fixture.source, chunkFrames: undefined };
	const chunk = await fixture.repository.readLegacyChunk(source, 1);
	assert.deepEqual(chunk.channels.map((channel) => [...channel]), [[0.75], [-0.75], [0.125]]);
	assert.deepEqual(fixture.reads, [[0, 8], [32, 40], [40, 52]]);
	await assert.rejects(fixture.repository.readLegacyChunk(source, 0.5), RangeError);
	assert.deepEqual(fixture.reads, [[0, 8], [32, 40], [40, 52]]);
});

test('an ordered COW stream reads legacy headers but skips replaced OPFS payloads', async () => {
	const fixture = legacyFixture();
	const overlay = sourceFixture([
		sourceRecord('overlay', 'edits', { ...fixture.geometry, storage: 'copy-on-write', baseSourceId: 'base' }),
		sourceRecord('base', 'audio', { ...fixture.source, ...fixture.geometry }),
	], [{
		...chunkRecord('edits', 0, -0.5), frames: 2,
		channels: [Float32Array.of(-0.5, -0.25), Float32Array.of(0.5, 0.25), new Float32Array(2)],
	}], { opfs: fixture.repository });
	const frames: number[] = [];
	const samples: number[] = [];
	for await (const chunk of overlay.reader.chunks('overlay')) {
		frames.push(chunk.frames);
		samples.push(...chunk.channels[0]!);
	}
	assert.deepEqual(frames, [2, 1]);
	assert.deepEqual(samples, [-0.5, -0.25, 0.75]);
	assert.deepEqual(fixture.reads, [[0, 8], [32, 40], [40, 52]]);
});

test('legacy OPFS rejects a replacement with a different extent from its physical header', async () => {
	const fixture = legacyFixture();
	const overlay = sourceFixture([
		sourceRecord('overlay', 'edits', { ...fixture.geometry, storage: 'copy-on-write', baseSourceId: 'base' }),
		sourceRecord('base', 'audio', { ...fixture.source, ...fixture.geometry }),
	], [chunkRecord('edits', 0, -0.5)], { opfs: fixture.repository });
	await assert.rejects(overlay.reader.chunks('overlay').next(), /replacement.*frame count/u);
	assert.deepEqual(overlay.decoded, []);
	assert.deepEqual(fixture.reads, [[0, 8]]);
});

test('legacy OPFS coalesced payloads reject truncation and cancellation before publication', async () => {
	const abort = new AbortController();
	const reason = new Error('cancel pending payload');
	const cancelled = legacyFixture((start) => { if (start === 40) abort.abort(reason); });
	await assert.rejects(cancelled.repository.readLegacyChunk(cancelled.source, 1, abort.signal), (error) => error === reason);
	const truncated = legacyFixture(undefined, true);
	await assert.rejects(truncated.repository.readLegacyChunk(truncated.source, 1), /truncated/iu);
});

test('legacy OPFS ordered reads refuse wrong channel geometry before opening the payload', async () => {
	const fixture = legacyFixture();
	const stream = fixture.repository.readLegacyChunks({ ...fixture.source, channelCount: 2 });
	await assert.rejects(stream.next(), /channel count/u);
	assert.deepEqual(fixture.reads, [[0, 8]]);
});

test('legacy OPFS random preserves the caller reason when cancellation lands during a malformed header read', async () => {
	const abort = new AbortController();
	const reason = new Error('Cancel before interpreting the legacy PCM header');
	const fixture = legacyFixture((start) => { if (start === 0) abort.abort(reason); });
	await assert.rejects(fixture.repository.readLegacyChunk({ ...fixture.source, channelCount: 2 }, 0, abort.signal),
		error => error === reason);
	assert.deepEqual(fixture.reads, [[0, 8]]);
});

test('OPFS audio reads preserve permission, cancellation and backend errors while identifying missing files', async () => {
	for (const failure of [new DOMException('Permission denied', 'SecurityError'), new DOMException('Quota exhausted', 'QuotaExceededError'),
		new DOMException('Cancelled', 'AbortError'), new Error('Audio backend unavailable'), new DOMException('Missing file', 'NotFoundError')]) {
		const repository = new OpfsRepository({ preferOpfs: true, opfsRoot: {
			async getDirectoryHandle() { return { async getFileHandle() { throw failure; } }; },
		} as unknown as FileSystemDirectoryHandle });
		const read = repository.readLegacyChunk({ path: 'lost.pcm', storage: 'opfs', chunkFrames: 4, channelCount: 1 }, 0);
		if (failure.name === 'NotFoundError') await assert.rejects(read, /requested local audio source is missing/iu);
		else await assert.rejects(read, (error) => error === failure);
	}
});

function legacyFixture(afterRead?: (start: number) => void, truncatePayload = false) {
	const chunks = [
		[Float32Array.of(0.25, 0.5), Float32Array.of(-0.25, -0.5), Float32Array.of(0, 1)],
		[Float32Array.of(0.75), Float32Array.of(-0.75), Float32Array.of(0.125)],
	];
	const bytes = new Uint8Array(52);
	let offset = 0;
	for (const channels of chunks) {
		const header = new DataView(bytes.buffer, offset, 8);
		header.setUint32(0, channels[0].length, true);
		header.setUint16(4, channels.length, true);
		offset += 8;
		for (const channel of channels) {
			bytes.set(new Uint8Array(channel.buffer), offset);
			offset += channel.byteLength;
		}
	}
	const blob = new Blob([bytes]);
	const reads: number[][] = [];
	const file: BlobLike = {
		size: blob.size,
		type: '',
		slice(start = 0, end = blob.size) {
			return {
				size: end - start,
				type: '',
				async arrayBuffer() {
					reads.push([start, end]);
					const payload = await blob.slice(start, end).arrayBuffer();
					afterRead?.(start);
					return truncatePayload && start === 40 ? payload.slice(0, -1) : payload;
				},
			} as BlobLike;
		},
		async arrayBuffer() { throw new Error('Whole legacy files must remain streaming.'); },
	};
	const repository = new OpfsRepository({
		preferOpfs: true,
		opfsRoot: {
			async getDirectoryHandle() {
				return { async getFileHandle() { return { async getFile() { return file; } }; } };
			},
		} as unknown as FileSystemDirectoryHandle,
	});
	const geometry = { chunkFrames: 2, channelCount: 3, chunkCount: 2, frameCount: 3, frameLength: 3 };
	return { repository, reads, geometry, source: { path: 'legacy.pcm', storage: 'opfs', chunkFrames: 2, channelCount: 3 } };
}
