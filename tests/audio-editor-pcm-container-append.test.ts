/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { PcmContainerWriter, parsePcmContainerIndex, readPcmContainerPayload } from '../src/common/editor/wavpack/container.js';
import { crc32, PCM_ENCODING_RAW_F32LE } from '../src/common/editor/wavpack/pcm.js';
import { deferred as createTestDeferred } from './helpers/async-test-control.ts';

const format = { channelCount: 1, sampleRate: 48_000, chunkFrames: 2 };

for (const [label, invalid, reason] of [
	['flags', { flags: 256 }, /chunk flags/u],
	['checksum', { pcmCrc32: -1 }, /CRC-32/u],
] as const) {
	test(`invalid PCM packet ${label} is rejected before the payload reaches the file`, async () => {
		const parts: BlobPart[] = [];
		const writer = new PcmContainerWriter({
			async write(part) { parts.push(part); },
			async close() {},
		}, format);
		await assert.rejects(writer.write({ ...packet([0.75, 0.5]), ...invalid }), reason);
		await writer.write(packet([-0, -0.5]));
		await writer.close();
		const file = new Blob(parts);
		const index = await parsePcmContainerIndex(file, { expectedChunkCount: 1, expectedFrameCount: 2 });
		const data = await readPcmContainerPayload(file, index.entries[0]!);
		assert.deepEqual([...new Float32Array(data.buffer, data.byteOffset, data.byteLength / Float32Array.BYTES_PER_ELEMENT)], [-0, -0.5]);
	});
}

test('queued PCM container writes cannot put another packet after a short final packet', async () => {
	const parts: BlobPart[] = [];
	const writer = new PcmContainerWriter({
		async write(part) { parts.push(part); },
		async close() {},
	}, format);
	const first = writer.write(packet([0.75]));
	const second = writer.write(packet([0.25, -0.25]));
	await Promise.all([first, assert.rejects(second, /final chunk/u)]);
	await writer.close();
	const index = await parsePcmContainerIndex(new Blob(parts), { expectedChunkCount: 1, expectedFrameCount: 1 });
	assert.equal(index.entries[0]?.frames, 1);
});

test('direct PCM container close joins the accepted payload before sealing its index', async () => {
	const entered = deferred();
	const release = deferred();
	const parts: BlobPart[] = [];
	let writes = 0;
	let closed = false;
	const writer = new PcmContainerWriter({
		async write(part) {
			writes++;
			if (writes === 2) {
				entered.resolve();
				await release.promise;
			}
			parts.push(part);
		},
		async close() { closed = true; },
	}, format);
	const writing = writer.write(packet([0.25, -0.25]));
	await entered.promise;
	const closing = writer.close();
	try {
		for (let turn = 0; turn < 8; turn++) await Promise.resolve();
		assert.equal(closed, false);
		assert.equal(writes, 2);
	} finally {
		release.resolve();
		await Promise.allSettled([writing, closing]);
	}
	await Promise.all([writing, closing]);
	const index = await parsePcmContainerIndex(new Blob(parts), { expectedChunkCount: 1, expectedFrameCount: 2 });
	assert.equal(index.entries[0]?.frames, 2);
});

test('an uncertain PCM append poisons its container and preserves the original storage error', async () => {
	const failure = new Error('partial OPFS write');
	let writes = 0;
	let aborts = 0;
	let closes = 0;
	const writer = new PcmContainerWriter({
		async write() {
			writes++;
			if (writes === 3) throw failure;
		},
		async close() { closes++; },
		async abort(reason) {
			assert.equal(reason, failure);
			aborts++;
		},
	}, format);
	await writer.write(packet([-0.5, -0.25]));
	await assert.rejects(writer.write(packet([0.25, 0.5])), (error: unknown) => error === failure);
	await assert.rejects(writer.write(packet([0.75, 0.25])), (error: unknown) => error === failure);
	await assert.rejects(writer.close(), (error: unknown) => error === failure);
	assert.deepEqual({ writes, aborts, closes }, { writes: 3, aborts: 1, closes: 0 });
});

function packet(samples: readonly number[]) {
	const payload = Float32Array.from(samples).buffer;
	return { encoding: PCM_ENCODING_RAW_F32LE, payload, frames: samples.length, pcmCrc32: crc32(payload) };
}

function deferred() {
	const { promise, resolve } = createTestDeferred<void>();
	return { promise, resolve };
}
