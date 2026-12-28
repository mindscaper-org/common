/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourcePcmChunk } from '../src/common/editor/storage/source-read-repository.ts';
import { chunkRecord, sourceFixture, sourceRecord } from './helpers/owned-source-read-session-fixture.ts';

const first = { index: 0, frames: 1, channels: [Float32Array.of(-0.25)] };

test('ordered PCM rejects a self-contradictory physical chunk inventory before decoding', async () => {
	const source = sourceRecord('audio', 'source', { chunkFrames: 2, frameCount: 3, frameLength: 3 });
	const fixture = sourceFixture([source], [physicalChunk(0, -0.25, 0.75)]);
	await assert.rejects(fixture.reader.chunks('audio').next(), /chunk count/u);
	assert.deepEqual(fixture.decoded, []);
});

test('ordered PCM detects a short legacy inventory that has a total but no declared chunk count', async () => {
	const source = sourceRecord('audio', 'source', { chunkCount: undefined, chunkFrames: undefined, frameCount: 3, frameLength: 3 });
	const fixture = sourceFixture([source], [physicalChunk(0, -0.25, 0.75)]);
	const stream = fixture.reader.chunks('audio');
	assert.equal((await stream.next()).value?.frames, 2);
	await assert.rejects(stream.next(), /frame count/u);
	const complete = sourceFixture([source], [physicalChunk(0, -0.25, 0.75), physicalChunk(1, 0.125)]);
	const values: number[][] = [];
	for await (const chunk of complete.reader.chunks('audio')) values.push([...chunk.channels[0]!]);
	assert.deepEqual(values, [[-0.25, 0.75], [0.125]]);
});

test('ordered COW validates inherited extents against the requesting generation before opening PCM', async () => {
	const root = sourceRecord('overlay', 'edits', { storage: 'copy-on-write', baseSourceId: 'audio' });
	const base = sourceRecord('audio', 'source', { chunkFrames: 2, frameCount: 2, frameLength: 2 });
	const fixture = sourceFixture([root, base], [physicalChunk(0, -0.25, 0.75)]);
	await assert.rejects(fixture.reader.chunks('overlay', { expectedSource: root }).next(), /frame geometry/u);
	assert.deepEqual(fixture.decoded, []);
});

test('ordered COW detects an incomplete inherited sequence at the requesting source boundary', async () => {
	const root = sourceRecord('overlay', 'edits', {
		storage: 'copy-on-write', baseSourceId: 'audio', chunkCount: 2, frameCount: 2, frameLength: 2,
	});
	const base = sourceRecord('audio', 'source');
	const fixture = sourceFixture([root, base], [physicalChunk(0, -0.25)]);
	const stream = fixture.reader.chunks('overlay');
	assert.equal((await stream.next()).done, false);
	await assert.rejects(stream.next(), /chunk count/u);
});

test('a pinned fallback stream closes before a malformed decoded packet reaches the caller', async () => {
	const source = sourceRecord('external', 'fallback', { storage: 'external-pcm' });
	for (const bad of [{ ...first, frames: 2 }, { ...first, channels: [new Float32Array()] }]) {
		const fixture = orderedFallback(source, [bad]);
		await assert.rejects(fixture.stream.next(), /frame geometry/u);
		assert.equal(fixture.closed(), 1);
	}
});

test('an ordered fallback cannot replay an index even when its frame total will match', async () => {
	const source = sourceRecord('external', 'fallback', {
		storage: 'external-pcm', chunkCount: 2, frameCount: 2, frameLength: 2,
	});
	const fixture = orderedFallback(source, [first, first]);
	assert.equal((await fixture.stream.next()).done, false);
	await assert.rejects(fixture.stream.next(), /chunk index/u);
	assert.equal(fixture.closed(), 1);
});

test('a pinned fallback cannot report successful end of stream with a missing final packet', async () => {
	const source = sourceRecord('external', 'fallback', {
		storage: 'external-pcm', chunkCount: 2, frameCount: 2, frameLength: 2,
	});
	const fixture = orderedFallback(source, [first]);
	assert.equal((await fixture.stream.next()).done, false);
	await assert.rejects(fixture.stream.next(), /chunk count/u);
	assert.equal(fixture.closed(), 1);
});

function orderedFallback(source: ReturnType<typeof sourceRecord>, packets: readonly SourcePcmChunk[]) {
	let closed = 0;
	const fixture = sourceFixture([], [], {
		fallback: {
			getMetadata: () => source,
			chunk: () => first,
			async *chunks() { try { yield* packets; } finally { closed++; } },
		},
	});
	return { stream: fixture.reader.chunks('external', { expectedSource: source }), closed: () => closed };
}

function physicalChunk(index: number, ...samples: number[]) {
	return { ...chunkRecord('source', index, 0), frames: samples.length, channels: [Float32Array.from(samples)] };
}
