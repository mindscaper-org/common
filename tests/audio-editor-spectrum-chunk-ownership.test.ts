/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { chunkGroupForModulePath, EDITOR_OPTIONAL_EXECUTION_CHUNK_TEST } from '../scripts/lib/build-chunk-groups.mjs';

test('per-track spectrum rendering shares the deferred analyzer chunk', () => {
	for (const separator of ['/', '\\']) {
		const path = 'src/common/editor/controller/analysis/internal/specialized-analysis-report.ts'.replaceAll('/', separator);
		assert.equal(chunkGroupForModulePath(path), 'editor-optional-execution');
	}
});

test('Contrast RMS stays with the deferred analyzer', () => {
	const path = 'src/common/editor/controller/analysis/internal/contrast-rms.ts';
	assert.ok(EDITOR_OPTIONAL_EXECUTION_CHUNK_TEST.test(path));
	assert.equal(chunkGroupForModulePath(path), 'editor-optional-execution');
});
