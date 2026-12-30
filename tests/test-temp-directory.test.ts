/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { withTestTempDirectory } from './helpers/test-temp-directory.ts';

test('a scoped temporary directory survives asynchronous work and is removed before the result is returned', async () => {
	const directory = await withTestTempDirectory('scape-temp-success-', async (root) => {
		const payload = join(root, 'payload.txt');
		await writeFile(payload, 'fixture content');
		assert.equal(await readFile(payload, 'utf8'), 'fixture content');
		return root;
	});
	await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('a synchronous failure retains its identity and removes the temporary directory', async () => {
	let directory = '';
	const failure = new Error('fixture failed');
	await assert.rejects(withTestTempDirectory('scape-temp-failure-', (root) => {
		directory = root;
		throw failure;
	}), (error: unknown) => error === failure);
	assert.ok(directory);
	await assert.rejects(stat(directory), { code: 'ENOENT' });
});
