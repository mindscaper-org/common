/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
	NativeImageSequenceVerifiedBodyReader,
} from '../desktop/native-image-sequence-body-reader.ts';
import { digestImageSequencePath, readImageSequenceRange } from '../desktop/native-image-sequence-import-storage.ts';
import { NATIVE_MEDIA_IMAGE_SEQUENCE_PACK_MAXIMUM_CHUNK_BYTES } from '../src/common/editor/native-media-image-sequence-pack-v25.ts';

test('verified body reader authenticates an unchanged asset only once across range reads', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'image-sequence-body-reader-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, 'body.pack');
	const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6);
	await writeFile(path, bytes);
	let authentications = 0;
	const reader = new NativeImageSequenceVerifiedBodyReader(async (value) => {
		authentications += 1;
		return digestImageSequencePath(value);
	});
	const sha256 = createHash('sha256').update(bytes).digest('hex');

	assert.deepEqual(await reader.read(path, sha256, 0, 3, 4), bytes.slice(0, 3));
	assert.deepEqual(await reader.read(path, sha256, 3, 3, 4), bytes.slice(3));
	assert.equal(authentications, 1);

	await writeFile(path, Uint8Array.of(6, 5, 4, 3, 2, 1));
	await assert.rejects(reader.read(path, sha256, 0, 3, 4), /changed after publication/iu);
	assert.equal(authentications, 2, 'a changed filesystem identity invalidates authentication');
});

test('concurrent cold reads share the same source-pack authentication', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'image-sequence-concurrent-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, 'body.pack');
	const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6);
	await writeFile(path, bytes);
	let authentications = 0;
	const reader = new NativeImageSequenceVerifiedBodyReader(async (value) => {
		authentications += 1;
		return digestImageSequencePath(value);
	});
	const sha256 = createHash('sha256').update(bytes).digest('hex');

	const chunks = await Promise.all([
		reader.read(path, sha256, 0, 3, 4),
		reader.read(path, sha256, 3, 3, 4),
	]);
	assert.deepEqual(chunks, [bytes.slice(0, 3), bytes.slice(3)]);
	assert.equal(authentications, 1);
});

test('a range outside the source pack is refused before hashing its body', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'image-sequence-invalid-range-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, 'body.pack');
	await writeFile(path, Uint8Array.of(1, 2, 3));
	const reader = new NativeImageSequenceVerifiedBodyReader(() => {
		throw new Error('an invalid range should not start authentication');
	});

	await assert.rejects(reader.read(path, 'f'.repeat(64), 1, 3, 4), /outside its bounded published asset/u);
});

test('a range keeps reading after partial filesystem reads and rejects early EOF', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'image-sequence-partial-read-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, 'body.pack');
	await writeFile(path, Uint8Array.of(1, 2, 3, 4, 5, 6));
	const handle = await open(path, 'r');
	const read = handle.read.bind(handle);
	t.mock.method(handle, 'read', async (buffer: Uint8Array, offset: number, length: number, position: number) => (
		read(buffer, offset, Math.min(2, length), position)
	));
	try {
		assert.deepEqual(await readImageSequenceRange(handle, 1, 4), Uint8Array.of(2, 3, 4, 5));
		await assert.rejects(readImageSequenceRange(handle, 1, 6), /short/u);
	} finally {
		await handle.close();
	}
});

test('a source-pack digest includes the exact final partial chunk', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'image-sequence-partial-digest-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, 'body.pack');
	const bytes = Buffer.alloc(NATIVE_MEDIA_IMAGE_SEQUENCE_PACK_MAXIMUM_CHUNK_BYTES + 3, 5);
	bytes.set([2, 3, 4], bytes.byteLength - 3);
	await writeFile(path, bytes);
	assert.deepEqual(await digestImageSequencePath(path), {
		length: bytes.byteLength,
		digest: createHash('sha256').update(bytes).digest('hex'),
	});
});
