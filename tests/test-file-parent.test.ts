/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { ensureTestFileParent, ensureTestFileParentSync } from './helpers/test-file-parent.ts';
import { createTestTempDirectory } from './helpers/test-temp-directory.ts';

test('parent setup recurses and leaves the fixture path available to the caller', async context => {
	const root = await createTestTempDirectory(context, 'test-file-parent-');
	const target = join(root, 'first', 'second', 'fixture.txt');
	await ensureTestFileParent(target);
	assert.ok((await stat(dirname(target))).isDirectory());
	await ensureTestFileParent(target);
	await assert.rejects(stat(target), { code: 'ENOENT' });
});

test('both forms surface a parent that is already a regular file', async context => {
	const root = await createTestTempDirectory(context, 'test-file-parent-blocked-');
	const target = join(root, 'parent', 'fixture.txt');
	await writeFile(dirname(target), 'existing file');
	await assert.rejects(ensureTestFileParent(target), { code: 'EEXIST' });
	assert.throws(() => ensureTestFileParentSync(target), { code: 'EEXIST' });
});

test('synchronous parent setup completes before returning', async context => {
	const root = await createTestTempDirectory(context, 'test-file-parent-sync-');
	const target = join(root, 'first', 'second', 'fixture.txt');
	ensureTestFileParentSync(target);
	assert.ok(statSync(dirname(target)).isDirectory());
	assert.throws(() => statSync(target), { code: 'ENOENT' });
});
