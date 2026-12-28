/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { readSampleBlockSourceChunk } from '../src/common/editor/storage/sample-block-source-reader.ts';
import { publishSampleBlockSource } from '../src/common/editor/storage/sample-block-source.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';
import { chunkRecord, sourceFixture, sourceRecord } from './helpers/owned-source-read-session-fixture.ts';

const pool = sourceRecord('pool', 'pool', { chunkFrames: 2, chunkCount: 2, frameCount: 4, frameLength: 4 });
const sequence = sourceRecord('sequence', 'sequence', {
	storage: 'sample-block-sequence', baseSourceId: 'pool', chunkFrames: 4, chunkCount: 1, frameCount: 4, frameLength: 4,
	sampleBlockChannels: [[{ start: 0, frameCount: 4, poolStartFrame: 0 }]],
});

test('stored sample-block ranges reject noncanonical pointers before opening the pool', async () => {
	const opened: number[] = [];
	for (const [pointer, diagnostic] of [
		[Number.NaN, /Invalid sample-block source range/u],
		[1, /Incomplete sample-block backing PCM/u],
		[0.5, /Invalid sample-block source range/u],
	] as const) {
		await assert.rejects(readSampleBlockSourceChunk({
			...sequence, sampleBlockChannels: [[{ start: 0, frameCount: 4, poolStartFrame: pointer }]],
		}, pool, 0, async index => {
			opened.push(index);
			return { index, frames: 2, channels: [Float32Array.of(0.25, 0.5)] };
		}), diagnostic);
	}
	assert.deepEqual(opened, []);
});

test('sample-block reads refuse an undersized backing channel before it can become silence', async () => {
	const chunk = readSampleBlockSourceChunk(sequence, pool, 0, async index =>
		({ index, frames: 2, channels: [Float32Array.of(0.25)] }));
	await assert.rejects(chunk, /geometry/u);
});

test('cancellation joins an active sample-block read and avoids opening the next pool chunk', async () => {
	const entered = deferred<void>(), held = deferred<void>(), controller = new AbortController();
	const reason = new Error('Cancel sample-block assembly');
	const indices: number[] = [];
	const reading = readSampleBlockSourceChunk(sequence, pool, 0, async index => {
		indices.push(index);
		if (index === 0) { entered.resolve(); await held.promise; }
		return { index, frames: 2, channels: [Float32Array.of(0.25, 0.5)] };
	}, controller.signal);
	const rejected = assert.rejects(reading, error => error === reason);
	void rejected.catch(() => undefined);
	await entered.promise;
	controller.abort(reason);
	const joined = await remainsPending(rejected);
	held.resolve();
	await rejected;
	assert.deepEqual({ joined, indices }, { joined: true, indices: [0] });
});

test('sample-block sessions reject a derived backing sequence before reading its physical pool', async () => {
	const fixture = sourceFixture([
		{ ...sequence, baseSourceId: 'nested' },
		{ ...sequence, id: 'nested', sourceToken: 'nested' },
		pool,
	], [chunkRecord('pool', 0, 0.5)]);
	const opening = fixture.reader.openSession('sequence').then(async session => {
		await session?.release();
		return session;
	});
	await assert.rejects(opening, /physical.*backing|backing.*physical/u);
	assert.deepEqual(fixture.decoded, []);
});

test('sample-block publication captures ranges and metadata before opening its backing source', async () => {
	const gate = deferred<void>();
	const block = { start: 0, frameCount: 4, poolStartFrame: 0 };
	const channels = [[block]];
	const metadata = { frameCount: 4, chunkFrames: 4, sampleRate: 48_000, channelCount: 1 };
	const publication = publishSampleBlockSource({
		async getMetadata() { await gate.promise; return pool; },
		async putDerivedMetadataIfBaseCurrent() { return 'published'; },
	}, 'captured-sequence', 'pool', channels, metadata);
	block.poolStartFrame = 2;
	channels.push([]);
	metadata.sampleRate = 96_000;
	gate.resolve();
	const record = await publication;
	assert.equal(record.sampleRate, 48_000);
	assert.equal(record.channelCount, 1);
	assert.deepEqual(record.sampleBlockChannels, [[{ start: 0, frameCount: 4, poolStartFrame: 0 }]]);
});
