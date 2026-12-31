/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { createTestTempDirectory } from './helpers/test-temp-directory.ts';
import { DESKTOP_EXPECTED_RUNTIME_FILES } from '../scripts/lib/desktop-project-library-runtime.mjs';
import { assertStagedDesktopImportsResolve } from '../scripts/lib/desktop-staged-import-hygiene.mjs';
import {
	collectApplicationDesktopRuntimeReferences, collectDesktopProductRuntimeClosure,
} from '../scripts/lib/desktop-product-runtime-staging.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY_MEMBERS = ['desktop/audiocom-authorization.js', 'desktop/audiocom-integration.js', 'desktop/audiocom-links.js'];
const CLOSURE_MEMBERS = [...ENTRY_MEMBERS, 'src/common/foundation/non-array-object.js'];

test('Framescaper stages the exact audio.com runtime closure from the shared desktop entries', async context => {
	const configuration = ts.getParsedCommandLineOfConfigFile(join(ROOT, 'config/typescript/tsconfig.desktop-runtime.json'), {}, {
		...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); },
	});
	assert.ok(configuration);
	const compiledRoot = await createTestTempDirectory(context, 'scape-audiocom-runtime-');
	for (const member of CLOSURE_MEMBERS) {
		assert.ok(DESKTOP_EXPECTED_RUNTIME_FILES.includes(member), `Global runtime must contain ${member}`);
		const sourcePath = join(ROOT, member.replace(/\.js$/u, '.ts'));
		if (ENTRY_MEMBERS.includes(member)) {
			assert.ok(configuration.fileNames.some(fileName => resolve(fileName) === sourcePath), `Runtime compiler must include ${sourcePath}`);
		}
		const source = await readFile(sourcePath, 'utf8');
		const compiled = ts.transpileModule(source, { fileName: sourcePath, compilerOptions: configuration.options });
		const outputPath = join(compiledRoot, member);
		await mkdir(dirname(outputPath), { recursive: true });
		await writeFile(outputPath, compiled.outputText);
	}
	await assertStagedDesktopImportsResolve(compiledRoot);
	const roots = await collectApplicationDesktopRuntimeReferences({
		applicationRoot: join(ROOT, 'desktop'), applicationFiles: ['main.mjs', 'preload.mjs'], completeFiles: CLOSURE_MEMBERS,
	});
	assert.deepEqual(roots, ENTRY_MEMBERS);
	assert.deepEqual(await collectDesktopProductRuntimeClosure({
		compiledRoot, completeFiles: CLOSURE_MEMBERS, rootFiles: roots, productId: 'framescaper',
	}), CLOSURE_MEMBERS);
});
