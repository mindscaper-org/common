/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { OpfsRepository } from '../src/common/editor/storage/opfs-repository.ts';
import { isStoredPcmReadDamage } from '../src/common/editor/storage/source-read-recovery.ts';
import { PCM_CONTAINER_STORAGE_TYPE } from '../src/common/editor/wavpack/container.js';
import { deferred } from './helpers/async-test-control.ts';
import { chunkRecord, sourceFixture, sourceRecord } from './helpers/owned-source-read-session-fixture.ts';
import { fixtureError } from './helpers/fixture-error.ts';

const geometry = { chunkCount: 1, frameCount: 2, chunkFrames: 2, channelCount: 1, sampleRate: 48_000 };
const canonical = sourceRecord('canonical', 'canonical-token', {
	...geometry, storage: PCM_CONTAINER_STORAGE_TYPE, path: 'canonical.scpcm',
});
const legacy = sourceRecord('legacy', 'legacy-token', { ...geometry, storage: 'opfs', path: 'legacy.pcm' });
const noDecode = async () => assert.fail('No stored PCM container should be decoded.');
const absent = () => new DOMException('Native entry is absent.', 'NotFoundError');
const denied = () => new DOMException('Storage permission was denied.', 'SecurityError');

function root(open: (create: boolean | undefined) => Promise<unknown>) {
	return {
		getDirectoryHandle: (_name: string, options?: FileSystemGetDirectoryOptions) => open(options?.create),
	} as unknown as FileSystemDirectoryHandle;
}
function manager(getDirectory: () => Promise<FileSystemDirectoryHandle>) {
	return { getDirectory } as unknown as StorageManager;
}
function repository(options: Partial<ConstructorParameters<typeof OpfsRepository>[0]> = {}) {
	return new OpfsRepository({ preferOpfs: true, syncWorkerClient: null, ...options });
}

test('PCM reads check an absent directory without creating it and recover once it exists', async () => {
	const opens: (boolean | undefined)[] = [];
	const bytes = new ArrayBuffer(16);
	const pcm = new DataView(bytes);
	pcm.setUint32(0, 2, true);
	pcm.setUint16(4, 1, true);
	pcm.setFloat32(8, 0.25, true);
	pcm.setFloat32(12, -0.5, true);
	let directoryExists = false;
	const reader = repository({ opfsRoot: root(async create => {
		opens.push(create);
		if (create) directoryExists = true;
		if (!directoryExists) throw absent();
		return { async getFileHandle() { return { async getFile() { return new File([bytes], 'legacy.pcm'); } }; } };
	}) });
	const f = sourceFixture([legacy, canonical], [], { opfs: reader });
	await assert.rejects(f.reader.chunk('canonical', 0), isStoredPcmReadDamage);
	await assert.rejects(f.reader.chunks('legacy').next(), isStoredPcmReadDamage);
	assert.equal(await reader.openPcmContainerReadView(canonical, noDecode), null);
	assert.deepEqual(opens, [false, false, false]);
	assert.ok(await reader.directory());
	assert.deepEqual((await f.reader.chunk('legacy', 0)).channels, [Float32Array.of(0.25, -0.5)]);
	assert.deepEqual(opens, [false, false, false, true]);
});

test('ordinary canonical playback preserves the permission refusal from the storage root', async () => {
	const failure = denied();
	const reader = repository({ storageManager: manager(async () => { throw failure; }) });
	const f = sourceFixture([canonical], [], { opfs: reader });
	await assert.rejects(f.reader.chunk('canonical', 0), error => error === failure && !isStoredPcmReadDamage(error));
});

test('a session preserves the exact directory refusal when it needs the physical PCM', async () => {
	const failure = denied();
	const reader = repository({ opfsRoot: root(async () => { throw failure; }) });
	const f = sourceFixture([canonical], [], { opfs: reader });
	const session = await f.reader.openSession('canonical');
	assert.ok(session);
	try { await assert.rejects(session.chunk(0), error => error === failure); }
	finally { await session.release(); }
});

test('a fully replaced PCM chunk plays even if optional positional admission is denied', async () => {
	const reader = repository({ opfsRoot: root(async () => { throw denied(); }) });
	const overlay = sourceRecord('overlay', 'edits', { ...geometry, storage: 'copy-on-write', baseSourceId: 'canonical' });
	const replacement = Float32Array.of(0.25, -0.5);
	const f = sourceFixture([overlay, canonical], [
		{ ...chunkRecord('edits', 0, 0), frames: 2, channels: [replacement] },
	], { opfs: reader });
	const session = await f.reader.openSession('overlay');
	assert.ok(session);
	try { assert.deepEqual((await session.chunk(0)).channels, [replacement]); }
	finally { await session.release(); }
});

test('a NotFoundError while obtaining the origin root proves no missing audio', async () => {
	const failure = absent();
	const reader = repository({ storageManager: manager(async () => { throw failure; }) });
	await assert.rejects(reader.readPcmContainerChunk(canonical, 0, noDecode), error => (
		error instanceof Error && error.cause === failure && !isStoredPcmReadDamage(error)
	));
});

test('pathless PCM records never consult OPFS before returning their admission result', async () => {
	let lookups = 0;
	const reader = repository({ opfsRoot: root(async () => { lookups += 1; return {}; }) });
	const source = { ...canonical, path: null };
	await assert.rejects(reader.readPcmContainerChunk(source, 0, noDecode), isStoredPcmReadDamage);
	assert.equal(await reader.openPcmContainerReadView(source, noDecode), null);
	assert.equal(lookups, 0);
});

for (const mode of ['point', 'ordered legacy', 'positional'] as const) {
	void test(`cancelling ${mode} PCM admission at the origin root prevents the directory lookup`, async () => {
		const cancellation = new AbortController();
		const entered = deferred<void>(), pending = deferred<FileSystemDirectoryHandle>();
		let actualLookups = 0;
		const read = repository({ storageManager: manager(() => { entered.resolve(); return pending.promise; }) });
		const opening = mode === 'point' ? read.readPcmContainerChunk(canonical, 0, noDecode, cancellation.signal)
			: mode === 'ordered legacy' ? read.readLegacyChunks(legacy, { signal: cancellation.signal }).next()
				: read.openPcmContainerReadView(canonical, noDecode, cancellation.signal);
		const rejected = assert.rejects(opening, error => error === cancellation.signal.reason);
		await entered.promise;
		cancellation.abort();
		pending.resolve(root(async () => { actualLookups += 1; return {}; }));
		await rejected;
		assert.equal(actualLookups, 0);
	});
}

test('a file lookup error named like native absence survives retained PCM playback', async () => {
	let failure: Error = fixtureError('Unconfirmed lookup.', { name: 'NotFoundError' });
	const reader = repository({ opfsRoot: root(async () => ({ async getFileHandle() { throw failure; } })) });
	await assert.rejects(reader.readLegacyChunk(legacy, 0), error => error === failure);
	failure = absent();
	await assert.rejects(reader.readLegacyChunk(legacy, 0), isStoredPcmReadDamage);
});

test('orphan deletion and sweeps leave an absent OPFS namespace uncreated', async () => {
	const opens: (boolean | undefined)[] = [];
	const opfs = repository({ opfsRoot: root(async create => {
		opens.push(create);
		if (!create) throw absent();
		return {};
	}) });
	await opfs.deletePath('discarded.blob');
	await opfs.cleanupOrphans(new Set(), 100);
	assert.deepEqual(opens, [false, false]);
});

test('exact cleanup confirms a missing namespace without creating it', async () => {
	const opens: (boolean | undefined)[] = [];
	const opfs = repository({ opfsRoot: root(async create => {
		opens.push(create);
		if (!create) throw absent();
		return {};
	}) });
	await opfs.deletePathExact('discarded.blob');
	await assert.rejects(opfs.deletePathExact(' invalid.blob'), TypeError);
	assert.deepEqual(opens, [false, false]);
});

test('exact cleanup preserves the native directory refusal and can retry', async () => {
	let lookups = 0;
	const failure = denied();
	const opfs = repository({ opfsRoot: root(async () => {
		lookups += 1;
		if (lookups === 1) throw failure;
		throw absent();
	}) });
	await assert.rejects(opfs.deletePathExact('discarded.blob'), error => error === failure);
	await opfs.deletePathExact('discarded.blob');
	assert.equal(lookups, 2);
});
