/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { openDatabase } from '../src/common/editor/storage/indexeddb-backend.ts';
import { LINKED_ORIGINAL_STORE_NAME } from '../src/common/editor/storage/linked-original-schema.ts';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { createStorageRepositories } from '../src/common/editor/storage/repositories.ts';
import type { SourcePcmChunk } from '../src/common/editor/storage/source-read-repository.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { createFixtureArray, createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const source = {
	kind: 'audio' as const,
	id: 'source',
	storageKey: 'storage',
	mimeType: 'audio/wav',
	frameCount: 24,
	channelCount: 1,
	sampleRate: 48_000,
	originalSampleRate: 48_000,
	sampleFormat: 'float32' as const,
	chunkFrames: 2,
};

test('a pinned linked session shares alias and owned-source checks at admission and both chunk edges', async (context) => {
	const fixture = await readFixture(context, 'indexeddb');
	const { database, indexedDB, sources, expected } = fixture;
	assert.ok(database && indexedDB);
	const transaction = context.mock.method(database, 'transaction');
	indexedDB.stats.cursorRequests.length = 0;

	const session = await sources.openReadSession(source.storageKey, { expectedSource: expected });
	assert.ok(session);
	try {
		const scopes = () => transaction.mock.calls.map(({ arguments: [names] }) => [...(typeof names === 'string' ? [names] : names)].sort());
		const sharedScope = [LINKED_ORIGINAL_STORE_NAME, 'sources'].sort();
		assert.equal(indexedDB.stats.cursorRequests.filter(({ store }) => store === LINKED_ORIGINAL_STORE_NAME).length, 2);
		assert.equal(scopes().filter(scope => scope.length === 2).length, 2);
		indexedDB.stats.getRequests.length = 0;
		indexedDB.stats.cursorRequests.length = 0;
		transaction.mock.resetCalls();
		for (let index = 0; index < 12; index++) {
			const chunk: SourcePcmChunk = await session.chunk(index);
			assert.deepEqual(chunk.channels[0], fixture.samples.slice(index * 2, index * 2 + 2));
		}
		assert.equal(indexedDB.stats.getRequests.length, 0);
		assert.equal(indexedDB.stats.cursorRequests.filter(({ store }) => store === LINKED_ORIGINAL_STORE_NAME).length, 24);
		assert.deepEqual(scopes(), createFixtureArray(24, () => sharedScope));
	} finally {
		await session.release();
	}
});

for (const backend of ['memory', 'indexeddb'] as const) {
	test(`managed promotion during a pinned linked chunk rejects its samples and releases the lease in ${backend}`, async (context) => {
		let promote: (() => Promise<void>) | undefined;
		const fixture = await readFixture(context, backend, async (offset) => {
			if (offset !== 44 || !promote) return;
			const publish = promote;
			promote = undefined;
			await publish();
		});
		const session = await fixture.sources.openReadSession(source.storageKey, { expectedSource: fixture.expected });
		assert.ok(session);
		promote = fixture.publishOwned;
		try {
			await assert.rejects(session.chunk(0), /generation changed during reading/u);
			assert.deepEqual((await fixture.sources.chunk(source.storageKey, 0)).channels[0], fixture.owned.slice(0, 2));
			assert.equal(fixture.releases, 1);
			await assert.rejects(session.chunk(0), /released/u);
		} finally {
			await session.release();
		}
		assert.equal(fixture.releases, 1);
	});
}

test('pinned linked admission captures the requested generation before asynchronous work', async (context) => {
	const fixture = await readFixture(context, 'memory');
	const expectedSource = { ...fixture.expected };
	const opening = fixture.sources.openReadSession(source.storageKey, { expectedSource });
	expectedSource.sourceToken = 'unrelated-generation';
	const session = await opening;
	assert.ok(session);
	try {
		assert.deepEqual((await session.chunk(0)).channels[0], fixture.samples.slice(0, 2));
	} finally {
		await session.release();
	}
});

test('whole-buffer linked loading rejects PCM promoted during its first body read and releases its range', async (context) => {
	let promote: (() => Promise<void>) | undefined;
	const fixture = await readFixture(context, 'indexeddb', async (offset) => {
		if (offset !== 44 || !promote) return;
		const publish = promote;
		promote = undefined;
		await publish();
	});
	promote = fixture.publishOwned;
	const createBuffer = (_channels: number, frames: number) => {
		const data = new Float32Array(frames);
		return { getChannelData: () => data };
	};
	await assert.rejects(fixture.sources.loadAudioBuffer(source.storageKey, { createBuffer }), /generation changed/u);
	assert.equal(fixture.releases, 1);
	const current = await fixture.sources.loadAudioBuffer(source.storageKey, { createBuffer });
	assert.deepEqual(current.getChannelData(), fixture.owned);
});

test('a pinned linked point read withdraws and releases its range on managed promotion', async (context) => {
	let promote: (() => Promise<void>) | undefined;
	const fixture = await readFixture(context, 'indexeddb', async (offset) => {
		if (offset !== 44 || !promote) return;
		const publish = promote;
		promote = undefined;
		await publish();
	});
	promote = fixture.publishOwned;
	await assert.rejects(fixture.sources.chunk(source.storageKey, 0, { expectedSource: fixture.expected }), /generation changed/u);
	assert.equal(fixture.releases, 1);
	assert.deepEqual((await fixture.sources.chunk(source.storageKey, 0)).channels[0], fixture.owned.slice(0, 2));
});

test('pinned linked admission refuses a stale generation before leasing external bytes', async (context) => {
	const fixture = await readFixture(context, 'indexeddb');

	await assert.rejects(fixture.sources.openReadSession(source.storageKey, {
		expectedSource: { ...fixture.expected, sourceToken: 'stale-generation' },
	}), /generation changed during reading/u);
	assert.equal(fixture.leases, 0);
});

test('a pinned linked read propagates a failed primary-key probe and releases its range', async (context) => {
	const fixture = await readFixture(context, 'indexeddb');
	assert.ok(fixture.indexedDB);
	const session = await fixture.sources.openReadSession(source.storageKey, { expectedSource: fixture.expected });
	assert.ok(session);
	const failure = new DOMException('Cannot read the owned PCM key.', 'UnknownError');
	fixture.indexedDB.failNextGetKeyForStore('sources', failure);
	try {
		await assert.rejects(session.chunk(0), (error: unknown) => error === failure);
		assert.equal(fixture.releases, 1);
	} finally {
		await session.release().catch(() => undefined);
	}
});

async function readFixture(
	context: TestContext,
	backend: 'memory' | 'indexeddb',
	onRange?: (offset: number) => Promise<void>,
) {
	const indexedDB = backend === 'indexeddb' ? createInstrumentedIndexedDB() : undefined;
	const name = `pinned-linked-${context.name}-${Date.now()}-${Math.random()}`;
	const database = indexedDB ? await openDatabase(indexedDB as unknown as IDBFactory, name) : null;
	const memory = getMemoryDatabase(name);
	const samples = createFixtureSamples(source.frameCount, (index) => (index % 8) / 8);
	const owned = Float32Array.from(samples, value => -value);
	const bytes = Uint8Array.from(encodeWav([samples], { float: true, dither: false, sampleRate: source.sampleRate }));
	const blob = new Blob([bytes], { type: source.mimeType });
	const revision = 'snapshot_binding_read_0001';
	let releases = 0;
	let leases = 0;
	const { sources, linkedOriginals } = createStorageRepositories({ memory, database: async () => database }, {
		revisionLimit: 20,
		preferOpfs: false,
		storageManager: null,
		opfsRoot: null,
		linkedOriginalPort: {
			load() { return { blob, locatorRevision: revision }; },
			leaseRange() {
				leases++;
				return {
					locatorRevision: revision,
					byteLength: bytes.byteLength,
					mimeType: blob.type,
					async readRange({ offset, length }) {
						await onRange?.(offset);
						return bytes.slice(offset, offset + length);
					},
					release() { releases++; },
				};
			},
		},
	});
	context.after(async () => {
		try { await sources.releaseReadSessions(); }
		finally { database?.close(); }
	});
	assert.ok(linkedOriginals);
	await linkedOriginals.bind('project-a', source, 'locator_binding_reader_001', { expectedLocatorRevision: revision });
	await linkedOriginals.bind('project-z', source, 'locator_binding_reader_001', { expectedLocatorRevision: revision });
	const expected = await sources.getMetadata(source.storageKey);
	assert.ok(expected);
	return {
		database, indexedDB, sources, expected, samples, owned,
		get releases() { return releases; },
		get leases() { return leases; },
		async publishOwned() {
			const writer = await sources.beginWrite(source.storageKey, {
				sampleRate: source.sampleRate, channelCount: source.channelCount, chunkFrames: source.chunkFrames,
			});
			for (let index = 0; index < owned.length; index += 2) await writer.write([owned.slice(index, index + 2)]);
			await writer.commit();
		},
	};
}
