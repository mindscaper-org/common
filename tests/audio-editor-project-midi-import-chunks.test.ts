/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { EDITOR_OPTIONAL_ARCHIVE_CHUNK_TEST, chunkGroupForModulePath } from '../scripts/lib/build-chunk-groups.mjs';

test('project MIDI readers remain in the deferred archive closure', () => {
	for (const name of ['ardour-import-midi', 'soundcraft-import-midi', 'interchange-midi-clock', 'timeline-interchange-midi',
		'timeline-interchange-midi-files', 'timeline-interchange-midi-channels', 'timeline-interchange-midi-read',
		'midi-export-channels', 'aaf-import-midi', 'midi-file-import-channel-routing', 'midi-file-import-destinations', 'midi-file-import-tracks']) {
		const path = `src/common/editor/${name}.ts`;
		assert.equal(EDITOR_OPTIONAL_ARCHIVE_CHUNK_TEST.test(path), true, name);
		assert.equal(chunkGroupForModulePath(path), null, name);
	}
});

test('Ardour port maps and input monitoring stay with their deferred import parser', () => {
	for (const name of ['ardour-output-port-map', 'ardour-input-monitoring']) {
		const path = `src/common/editor/${name}.ts`;
		assert.equal(EDITOR_OPTIONAL_ARCHIVE_CHUNK_TEST.test(path), true, name);
		assert.equal(chunkGroupForModulePath(path), null, name);
	}
});
