/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { SourceReadRepository } from '../src/common/editor/storage/source-read-repository.ts';
import { chunkRecord, copyOnWriteFixture, sourceFixture, sourceRecord } from './helpers/owned-source-read-session-fixture.ts';

test('a random read stops before opening fallback PCM if cancelled during owned metadata lookup', async (context) => {
	const controller = new AbortController();
	const reason = new Error('Cancel before linked lookup.');
	let fallbackReads = 0;
	const fixture = sourceFixture([], [], {
		fallback: {
			getMetadata: () => null,
			async *chunks() { /* This test uses random access. */ },
			chunk(index) {
				fallbackReads++;
				return { index, frames: 1, channels: [Float32Array.of(0.25)] };
			},
		},
	});
	context.mock.method(fixture.records, 'getMetadata', async () => {
		controller.abort(reason);
		return null;
	});
	await assert.rejects(fixture.reader.chunk('external', 0, { signal: controller.signal }), (error) => error === reason);
	assert.equal(fallbackReads, 0);
});

test('a cancelled overlay lookup cannot start reading the base generation', async (context) => {
	const controller = new AbortController();
	const reason = new Error('Cancel before reading the base.');
	const fixture = copyOnWriteFixture();
	context.mock.method(fixture.records, 'chunk', async () => {
		controller.abort(reason);
		return null;
	});
	await assert.rejects(fixture.reader.chunk('derived', 1, { signal: controller.signal }), (error) => error === reason);
	assert.deepEqual(fixture.metadataReads, ['derived']);
});

test('random reads reject fractional chunk indices before touching storage', async () => {
	const fixture = sourceFixture([sourceRecord('audio', 'token')], [chunkRecord('token', 0, 0.25)]);
	await assert.rejects(fixture.reader.chunk('audio', 0.75), RangeError);
	assert.deepEqual(fixture.metadataReads, []);
});

test('copy-on-write reads return their replacement iterator when the first read is cancelled', async () => {
	const controller = new AbortController();
	let iteratorReturns = 0;
	const replacementIterator = {
		async next() {
			controller.abort(new DOMException('cancel derived read', 'AbortError'));
			return {
				done: false as const,
				value: { index: 0, sourceToken: 'replacement-token', frames: 1 },
			};
		},
		async return() {
			iteratorReturns += 1;
			return { done: true as const, value: undefined };
		},
	};
	const repository = new SourceReadRepository({
		records: {
			getMetadata: async () => ({
				id: 'derived',
				storage: 'copy-on-write',
				sourceToken: 'replacement-token',
				baseSourceId: 'base',
				chunkCount: 1,
			}),
			chunks: () => ({ [Symbol.asyncIterator]: () => replacementIterator }),
		} as never,
		pcm: {} as never,
		opfs: {} as never,
	});

	const iterator = repository.chunks('derived', { signal: controller.signal })[Symbol.asyncIterator]();
	await assert.rejects(
		iterator.next(),
		(error: unknown) => error instanceof Error && error.name === 'AbortError',
	);
	assert.equal(iteratorReturns, 1);
});
