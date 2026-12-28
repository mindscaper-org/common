/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { PcmRepository } from '../src/common/editor/storage/pcm-repository.ts';
import { createProjectStore } from '../src/common/editor/storage.js';
import { chunkRecord, copyOnWriteFixture, sourceFixture, sourceRecord } from './helpers/owned-source-read-session-fixture.ts';

for (const mode of ['random', 'ordered'] as const) {
	test(`${mode} PCM refuses a stale requested generation before decode`, async () => {
		const previous = sourceRecord('audio', 'previous');
		const fixture = sourceFixture([sourceRecord('audio', 'current')], [chunkRecord('current', 0, 0.75)]);
		const options = { expectedSource: previous };
		const result = mode === 'random' ? fixture.reader.chunk('audio', 0, options)
			: fixture.reader.chunks('audio', options).next();
		await assert.rejects(result, /generation changed/u);
		assert.deepEqual(fixture.decoded, []);
		assert.deepEqual((await fixture.reader.chunk('audio', 0)).channels[0], Float32Array.of(0.75));
	});
}

test('the project store captures the ordered read generation when creating its iterator', async () => {
	const store = createProjectStore({ indexedDB: null, databaseName: `generation-stream-${crypto.randomUUID()}` });
	try {
		const expectedSource = { ...sourceRecord('audio', 'previous') };
		store.memory.sources.set('audio', sourceRecord('audio', 'current'));
		const record = chunkRecord('current', 0, 0.75);
		store.memory.sourceChunks.set(record.key, record);
		const stream = store.readSourceChunks('audio', { expectedSource });
		expectedSource.sourceToken = 'current';
		await assert.rejects(stream.next(), /generation changed/u);
	} finally {
		await store.close();
	}
});

test('a pinned ordered COW stream rechecks its base before decoding the next chunk', async () => {
	const fixture = copyOnWriteFixture();
	const expectedSource = await fixture.records.getMetadata('derived');
	assert.ok(expectedSource);
	const stream = fixture.reader.chunks('derived', { expectedSource });
	const first = await stream.next();
	assert.equal(first.done, false);
	assert.deepEqual(first.value.channels[0], Float32Array.of(-0.5));
	fixture.metadata.set('base', sourceRecord('base', 'replaced', { chunkCount: 2 }));
	await assert.rejects(stream.next(), /generation changed/u);
	assert.ok(!fixture.decoded.includes('base-token:1'));
	assert.deepEqual(await stream.next(), { done: true, value: undefined });
});

test('a pinned fallback stream closes before yielding a chunk replaced during decoding', async () => {
	const expectedSource = sourceRecord('external', 'previous', { storage: 'external-pcm' });
	let metadata = expectedSource;
	let closed = 0;
	const fixture = sourceFixture([], [], {
		fallback: {
			getMetadata: () => metadata,
			chunk: () => ({ index: 0, frames: 1, channels: [Float32Array.of(0.75)] }),
			async *chunks() {
				try {
					metadata = { ...expectedSource, sourceToken: 'replacement' };
					yield { index: 0, frames: 1, channels: [Float32Array.of(0.75)] };
				} finally { closed++; }
			},
		},
	});
	const stream = fixture.reader.chunks('external', { expectedSource });
	await assert.rejects(stream.next(), /generation changed/u);
	assert.equal(closed, 1);
});

test('a pinned fallback point read works without a session and fences owned promotion', async () => {
	const expectedSource = sourceRecord('external', 'previous', { storage: 'external-pcm' });
	let promote = () => {};
	const fixture = sourceFixture([], [], {
		fallback: {
			getMetadata: () => expectedSource,
			async *chunks() { /* Test the point-read port directly. */ },
			chunk: () => {
				promote();
				return { index: 0, frames: 1, channels: [Float32Array.of(0.25)] };
			},
		},
	});
	assert.deepEqual((await fixture.reader.chunk('external', 0, { expectedSource })).channels[0], Float32Array.of(0.25));
	promote = () => { fixture.metadata.set('external', sourceRecord('external', 'owned')); };
	await assert.rejects(fixture.reader.chunk('external', 0, { expectedSource }), /generation changed/u);
});

test('a replacement with fewer chunks cannot dictate the pinned read error', async () => {
	const expectedSource = sourceRecord('audio', 'previous', { chunkCount: 2 });
	const fixture = sourceFixture([sourceRecord('audio', 'current')], []);
	await assert.rejects(fixture.reader.chunk('audio', 1, { expectedSource }), /generation changed/u);
});

test('an ordinary ordered read reports cancellation observed after its last chunk', async () => {
	const fixture = sourceFixture([sourceRecord('audio', 'current')], [chunkRecord('current', 0, 0.75)]);
	const abort = new AbortController();
	const stream = fixture.reader.chunks('audio', { signal: abort.signal });
	assert.equal((await stream.next()).done, false);
	const reason = new Error('Withdraw the ordered read.');
	abort.abort(reason);
	await assert.rejects(stream.next(), (error) => error === reason);
});

test('an ordered COW stream decodes only the winning record across stacked overrides', async () => {
	const fixture = sourceFixture([
		sourceRecord('top', 'top-token', { storage: 'copy-on-write', baseSourceId: 'middle', chunkCount: 3, frameCount: 3, frameLength: 3 }),
		sourceRecord('middle', 'middle-token', { storage: 'copy-on-write', baseSourceId: 'base', chunkCount: 3, frameCount: 3, frameLength: 3 }),
		sourceRecord('base', 'base-token', { chunkCount: 3, frameCount: 3, frameLength: 3 }),
	], [
		chunkRecord('top-token', 0, -0.5), chunkRecord('middle-token', 0, -0.25),
		chunkRecord('middle-token', 1, -0.75),
		chunkRecord('base-token', 0, 0.125), chunkRecord('base-token', 1, 0.25), chunkRecord('base-token', 2, 0.5),
	]);
	const samples: number[] = [];
	for await (const chunk of fixture.reader.chunks('top')) samples.push(...chunk.channels[0]!);
	assert.deepEqual(samples, [-0.5, -0.75, 0.5]);
	assert.deepEqual(fixture.decoded, ['top-token:0', 'middle-token:1', 'base-token:2']);
});

test('a missing base extent still rejects an overlay record, even when it could provide samples', async () => {
	const fixture = sourceFixture([
		sourceRecord('derived', 'overlay', { storage: 'copy-on-write', baseSourceId: 'base', chunkCount: 2, frameCount: 2, frameLength: 2 }),
		sourceRecord('base', 'base-token'),
	], [chunkRecord('overlay', 1, -0.5), chunkRecord('base-token', 0, 0.25)]);
	const stream = fixture.reader.chunks('derived');
	assert.equal((await stream.next()).done, false);
	await assert.rejects(stream.next(), /replacement points beyond/u);
});

test('ordered PCM rejects a duplicate base index even when total frames would match', async () => {
	const fixture = sourceFixture([sourceRecord('base', 'token', { chunkCount: 2, frameCount: 2 })], [
		chunkRecord('token', 0, 0.125), { ...chunkRecord('token', 1, 0.75), index: 0 },
	]);
	const stream = fixture.reader.chunks('base');
	assert.equal((await stream.next()).done, false);
	await assert.rejects(stream.next(), /chunk index/u);
	assert.deepEqual(fixture.decoded, ['token:0']);
});

test('ordered PCM rejects premature exhaustion of its declared base extent', async () => {
	const fixture = sourceFixture([sourceRecord('base', 'token', { chunkCount: 2, frameCount: 2, frameLength: 2 })], [
		chunkRecord('token', 0, 0.125),
	]);
	const stream = fixture.reader.chunks('base');
	assert.equal((await stream.next()).done, false);
	await assert.rejects(stream.next(), /chunk count/u);
});

test('ordered COW reports a missing committed override instead of completing with original audio', async () => {
	const fixture = sourceFixture([
		sourceRecord('derived', 'overlay', { storage: 'copy-on-write', baseSourceId: 'base', chunkCount: 2, frameCount: 2, frameLength: 2, overrideChunkCount: 2 }),
		sourceRecord('base', 'token', { chunkCount: 2, frameCount: 2, frameLength: 2 }),
	], [chunkRecord('overlay', 0, -0.5), chunkRecord('token', 0, 0.125), chunkRecord('token', 1, 0.75)]);
	const stream = fixture.reader.chunks('derived');
	assert.equal((await stream.next()).done, false);
	await assert.rejects(stream.next(), /missing.*replacement/u);
	assert.deepEqual(fixture.decoded, ['overlay:0']);
});

test('pinned COW rejects a fallback generation changed while its overlay is decoded', async () => {
	const overlay = sourceRecord('derived', 'overlay', { storage: 'copy-on-write', baseSourceId: 'external' });
	let external = sourceRecord('external', 'original', { storage: 'external-pcm' });
	const fallbackChunk = { index: 0, frames: 1, channels: [Float32Array.of(0.125)] };
	const fixture = sourceFixture([overlay], [chunkRecord('overlay', 0, -0.5)], {
		afterDecode() { external = { ...external, sourceToken: 'replacement' }; },
		fallback: {
			getMetadata: () => external,
			chunk: () => fallbackChunk,
			async *chunks() { yield fallbackChunk; },
		},
	});
	const stream = fixture.reader.chunks('derived', { expectedSource: overlay });
	await assert.rejects(stream.next(), /generation changed/u);
	assert.deepEqual(await stream.next(), { done: true, value: undefined });
});

test('ordered COW rejects an extra undeclared override before its samples reach the consumer', async () => {
	const fixture = sourceFixture([
		sourceRecord('derived', 'overlay', { storage: 'copy-on-write', baseSourceId: 'base', overrideChunkCount: 0 }),
		sourceRecord('base', 'token'),
	], [chunkRecord('overlay', 0, -0.5), chunkRecord('token', 0, 0.125)]);
	await assert.rejects(fixture.reader.chunks('derived').next(), /extra.*replacement/u);
	assert.deepEqual(fixture.decoded, []);
});

test('ordered PCM rejects a base chunk beyond declared storage before decoding it', async () => {
	const fixture = sourceFixture([sourceRecord('base', 'token')], [
		chunkRecord('token', 0, 0.125), chunkRecord('token', 1, 0.75),
	]);
	const stream = fixture.reader.chunks('base');
	assert.equal((await stream.next()).done, false);
	await assert.rejects(stream.next(), /chunk count/u);
	assert.deepEqual(fixture.decoded, ['token:0']);
});

test('ordered COW rejects replacement frames that disagree with the physical IndexedDB chunk', async () => {
	const fixture = sourceFixture([
		sourceRecord('derived', 'overlay', { storage: 'copy-on-write', baseSourceId: 'base' }),
		sourceRecord('base', 'token'),
	], [{ ...chunkRecord('overlay', 0, -0.5), frames: 2, channels: [Float32Array.of(-0.5, 0.5)] },
		chunkRecord('token', 0, 0.125)]);
	await assert.rejects(fixture.reader.chunks('derived').next(), /replacement.*frame count/u);
	assert.deepEqual(fixture.decoded, []);
});

test('direct and owned COW point reads reject an oversized final replacement before decoding it', async () => {
	const geometry = { chunkCount: 2, chunkFrames: 4, frameCount: 5, frameLength: 5 };
	const fixture = sourceFixture([
		sourceRecord('derived', 'overlay', { ...geometry, storage: 'copy-on-write', baseSourceId: 'base' }),
		sourceRecord('base', 'token', geometry),
	], [{ ...chunkRecord('overlay', 1, -0.5), frames: 2, channels: [Float32Array.of(-0.5, 0.5)] }]);
	await assert.rejects(fixture.reader.chunk('derived', 1), /frame.*geometry/u);
	const session = await fixture.reader.openSession('derived');
	assert.ok(session);
	try { await assert.rejects(session.chunk(1), /frame.*geometry/u); }
	finally { await session.release(); }
	assert.deepEqual(fixture.decoded, []);
});

test('direct and owned COW inheritance validate the requested source extent', async () => {
	const fixture = sourceFixture([
		sourceRecord('derived', 'overlay', { storage: 'copy-on-write', baseSourceId: 'base' }),
		sourceRecord('base', 'token', { chunkFrames: 2, frameCount: 2, frameLength: 2 }),
	], [{ ...chunkRecord('token', 0, 0.25), frames: 2, channels: [Float32Array.of(0.25, 0.5)] }]);
	await assert.rejects(fixture.reader.chunk('derived', 0), /frame.*geometry/u);
	const session = await fixture.reader.openSession('derived');
	assert.ok(session);
	try { await assert.rejects(session.chunk(0), /frame.*geometry/u); }
	finally { await session.release(); }
});

test('ordered PCM rejects redistributed frames even when the complete buffer would match', async () => {
	const fixture = sourceFixture([
		sourceRecord('base', 'token', { chunkFrames: 2, chunkCount: 2, frameCount: 4, frameLength: 4 }),
	], [
		chunkRecord('token', 0, 0.25),
		{ ...chunkRecord('token', 1, 0.5), frames: 3, channels: [Float32Array.of(0.5, 0.75, 1)] },
	]);
	await assert.rejects(fixture.reader.chunks('base').next(), /frame.*geometry/u);
	assert.deepEqual(fixture.decoded, []);
});

test('legacy planar decoding refuses a channel count different from its source metadata', async () => {
	const pcm = new PcmRepository();
	await assert.rejects(pcm.decodeRecord(chunkRecord('legacy', 0, 0.25),
		sourceRecord('legacy', 'legacy', { channelCount: 2 })),
	/channel.*(count|layout)/u);
	assert.deepEqual((await pcm.decodeRecord(chunkRecord('legacy', 0, 0.25),
		sourceRecord('legacy', 'legacy'))).channels[0], Float32Array.of(0.25));
});
