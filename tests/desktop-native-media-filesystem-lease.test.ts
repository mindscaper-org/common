/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, readFile, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createTestTempDirectory } from './helpers/test-temp-directory.ts';
import {
	acquireNativeMediaDirectoryLease,
	acquireNativeMediaFileLease,
	removeNativeMediaLeasedDirectory,
	removeNativeMediaLeasedFile,
} from '../desktop/native-media-filesystem-lease.ts';

test('one small native file is hashed with a size-matched buffer and no EOF read', async (context) => {
	const root = await createTestTempDirectory(context, 'framescaper-small-native-file-');
	const path = join(root, 'output');
	await writeFile(path, 'small');
	const probe = await open(path, 'r');
	const prototype = Object.getPrototypeOf(probe) as Pick<FileHandle, 'read'>;
	await probe.close();
	const read = context.mock.method(prototype, 'read');
	const lease = await acquireNativeMediaFileLease({ path, byteLength: 5 });
	await lease.close();
	assert.equal(read.mock.callCount(), 1);
	const buffer = read.mock.calls[0]?.arguments[0];
	assert.ok(Buffer.isBuffer(buffer));
	assert.equal(buffer.byteLength, 5);
});

test('leased output cleanup refuses to unlink a replacement identity', async () => {
	const root = await mkdtemp(join(tmpdir(), 'framescaper-output-lease-'));
	try {
		const path = join(root, '.output.tmp');
		const displaced = join(root, '.output.displaced');
		await writeFile(path, 'host output');
		const lease = await acquireNativeMediaFileLease({ path, maximumBytes: 1_024 });
		await rename(path, displaced);
		await writeFile(path, 'replacement output');
		await assert.rejects(
			removeNativeMediaLeasedFile(lease),
			/authenticated identity, length, or digest/u,
		);
		assert.equal(String(await readFile(path)), 'replacement output');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('leased reservation cleanup refuses to remove a replacement directory identity', async () => {
	const root = await mkdtemp(join(tmpdir(), 'framescaper-directory-lease-'));
	try {
		const path = join(root, 'reservation');
		const displaced = join(root, 'reservation-displaced');
		await mkdir(path);
		const lease = await acquireNativeMediaDirectoryLease({ path });
		await rename(path, displaced);
		await mkdir(path);
		await writeFile(join(path, 'belongs-to-replacement'), 'keep');
		await assert.rejects(
			removeNativeMediaLeasedDirectory(lease),
			/directory no longer matches its granted identity/u,
		);
		assert.equal((await stat(path)).isDirectory(), true);
		assert.equal(String(await readFile(join(path, 'belongs-to-replacement'))), 'keep');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
