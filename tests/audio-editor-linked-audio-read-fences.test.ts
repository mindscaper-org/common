/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { LinkedAudioOriginalSourceReader } from '../src/common/editor/storage/linked-audio-original-source-reader.ts';
import { LinkedOriginalResolver, type LinkedOriginalPort } from '../src/common/editor/storage/linked-original-resolver.ts';
import { LINKED_ORIGINAL_STORE_NAME, linkedOriginalBindingKey } from '../src/common/editor/storage/linked-original-schema.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { repositoryFixture } from './helpers/linked-original-repository-fixture.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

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

for (const ranged of [false, true]) {
	test(`linked PCM uses the whole alias inventory as its only read fence (range: ${ranged})`, async (context) => {
		const fixture = await readFixture(context, { ranged });
		const session = await fixture.reader.openSession(source.storageKey);
		try {
			fixture.indexedDB.stats.getRequests.length = 0;
			fixture.indexedDB.stats.cursorRequests.length = 0;
			for (let index = 0; index < 12; index++) {
				const chunk = await session.chunk(index);
				assert.deepEqual(chunk.channels[0], fixture.samples.slice(index * 2, index * 2 + 2));
			}
			assert.equal(fixture.indexedDB.stats.getRequests.filter(({ store }) => store === LINKED_ORIGINAL_STORE_NAME).length, 0);
			assert.equal(fixture.indexedDB.stats.cursorRequests.filter(({ store }) => store === LINKED_ORIGINAL_STORE_NAME).length, 24);
		} finally {
			await session.release();
		}
	});
}

test('the fence rejects an exact-token alias whose persisted geometry changes during PCM decoding', async (context) => {
	let mutateAlias: () => void = () => undefined;
	const fixture = await readFixture(context, {
		ranged: true,
		onRange(offset) { if (offset === 44) mutateAlias(); },
	});
	const alias = fixture.alias;
	mutateAlias = () => {
		const key = linkedOriginalBindingKey(alias.projectId, alias.sourceId);
		fixture.indexedDB.seedRecord(fixture.databaseName, LINKED_ORIGINAL_STORE_NAME, {
			key,
			projectId: alias.projectId,
			binding: { ...alias, sourceShape: { ...alias.sourceShape, chunkFrames: 4 } },
		}, key);
	};

	await assert.rejects(fixture.reader.chunk(source.storageKey, 0), /geometry|alias.*changed/u);
	assert.equal(fixture.releases, 1);
});

test('one range WAV inspection reads the RIFF header only once after digest verification', async (context) => {
	const fixture = await readFixture(context, { ranged: true });
	const chunk = await fixture.reader.chunk(source.storageKey, 0);

	assert.deepEqual(chunk.channels[0], fixture.samples.slice(0, 2));
	const headers = fixture.ranges.filter(({ offset, length }) => offset === 0 && length <= 12);
	assert.deepEqual(headers, [{ offset: 0, length: 12 }]);
	assert.equal(fixture.releases, 1);
});

for (const [phase, abortOffset, abortLength] of [['inspection', 0, 12], ['chunk decoding', 44, 8]] as const) {
	test(`direct linked PCM reads preserve an opaque cancellation reason during ${phase}`, async (context) => {
		const controller = new AbortController();
		const reason = Object.freeze({ phase, code: 'user-cancelled' });
		const fixture = await readFixture(context, {
			ranged: true,
			onRange(offset, length) { if (offset === abortOffset && length === abortLength) controller.abort(reason); },
		});

		await assert.rejects(
			fixture.reader.chunk(source.storageKey, 0, { signal: controller.signal }),
			(error: unknown) => error === reason,
		);
		assert.equal(fixture.releases, 1);
	});
}

async function readFixture(
	context: TestContext,
	{ ranged, onRange }: Readonly<{ ranged: boolean; onRange?(offset: number, length: number): void }>,
) {
	const { indexedDB, databaseName, repository } = await repositoryFixture(context, 'pcm-read-fence', 'indexeddb');
	assert.ok(indexedDB);
	const samples = createFixtureSamples(source.frameCount, (index) => (index % 8) / 8);
	const bytes = Uint8Array.from(encodeWav([samples], { float: true, dither: false, sampleRate: source.sampleRate }));
	const blob = new Blob([bytes], { type: source.mimeType });
	const revision = 'snapshot_binding_read_0001';
	const ranges: { offset: number; length: number }[] = [];
	let releases = 0;
	const port: LinkedOriginalPort = {
		load() { return { blob, locatorRevision: revision }; },
	};
	if (ranged) port.leaseRange = () => ({
		locatorRevision: revision,
		byteLength: bytes.byteLength,
		mimeType: blob.type,
		readRange({ offset, length }) {
			ranges.push({ offset, length });
			onRange?.(offset, length);
			return bytes.slice(offset, offset + length);
		},
		release() { releases++; },
	});
	const resolver = new LinkedOriginalResolver(repository, port);
	await resolver.bind('project-a', source, 'locator_binding_reader_001', { expectedLocatorRevision: revision });
	const alias = await resolver.bind('project-z', source, 'locator_binding_reader_001', { expectedLocatorRevision: revision });
	return {
		alias, databaseName, indexedDB, ranges, samples,
		reader: new LinkedAudioOriginalSourceReader({ bindings: repository, resolver }),
		get releases() { return releases; },
	};
}
