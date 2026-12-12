/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';

import { eagerImportsOfLazyOwners, sourceModules } from './helpers/eager-chunk-group-crossings.ts';

test('source inventories normalize directory separators before matching chunk owners', async context => {
	const root = await mkdtemp(join(tmpdir(), 'chunk-source-modules-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, 'nested'));
	await writeFile(join(root, 'entry.js'), '');
	await writeFile(join(root, 'nested', 'leaf.ts'), '');
	await writeFile(join(root, 'ignored.json'), '{}');
	const expected = [join(root, 'entry.js'), join(root, 'nested', 'leaf.ts')];
	assert.deepEqual(sourceModules(root), expected);
	assert.deepEqual(sourceModules(root + sep), expected);
});

test('the eager crossing scan reads each module once and excludes worker roots', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'eager-chunk-crossings-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const editor = join(root, 'src', 'common', 'editor');
	const lazy = join(editor, 'controller', 'export', 'internal');
	const main = join(editor, 'video-retime-runtime-mapping.ts');
	const worker = join(editor, 'scan-worker.ts');
	const deferred = join(lazy, 'export-service.ts');
	await mkdir(lazy, { recursive: true });
	const lazyImport = "import { run } from './controller/export/internal/export-service.ts';";
	await writeFile(main, `${lazyImport}\nnew Worker(new URL('./scan-worker.ts', import.meta.url));`);
	await writeFile(worker, lazyImport);
	await writeFile(deferred, 'export function run() {}');

	const reads = context.mock.method(fs, 'readFileSync');
	syncBuiltinESMExports();
	context.after(() => {
		reads.mock.restore();
		syncBuiltinESMExports();
	});
	const crossings = eagerImportsOfLazyOwners([editor]);
	assert.equal(crossings.length, 1);
	assert.match(crossings[0]!, /video-retime-runtime-mapping\.ts \[editor-domain\] -> .*export-service\.ts \[editor-optional-export\]$/u);
	const moduleReads = reads.mock.calls.map(({ arguments: [path] }) => path)
		.filter((path): path is string => typeof path === 'string' && path.startsWith(`${editor}${sep}`));
	assert.deepEqual(moduleReads.sort(), [main, worker, deferred].sort());

	await writeFile(main, "new Worker(new URL('./scan-worker.ts', import.meta.url));");
	assert.deepEqual(eagerImportsOfLazyOwners([editor]), []);
});
