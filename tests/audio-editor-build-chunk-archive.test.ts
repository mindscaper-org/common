/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { chunkGroupForModulePath, EDITOR_OPTIONAL_ARCHIVE_CHUNK_TEST } from '../scripts/lib/build-chunk-groups.mjs';

test('shared offline audio asset records belong to the Scape archive byte owner', () => {
	assert.equal(chunkGroupForModulePath('src/common/editor/scape-offline-audio-asset-bytes.ts'), 'editor-scape-archive-bytes');
	assert.equal(chunkGroupForModulePath('src/common/editor/scape-offline-audio-asset-admission.ts'), 'editor-domain');
});

test('optional archive code and its ZIP vendor are placed by dynamic reachability', () => {
	for (const path of [
		'src/common/editor/scape-project-reopen-assets.ts',
		'src/common/editor/scape-offline-audio-asset.ts',
		'src/common/editor/scape-project.js',
		'src/common/editor/scape-archive-layout.ts',
		'src/common/editor/scape-archive-layout-witness.ts',
		'src/common/editor/scape-import-transaction.ts',
		'src/common/editor/aup-legacy.js',
		'src/common/editor/aup-legacy-batch-plan.ts',
		'src/common/editor/aup-legacy-file-index.ts',
		'src/common/editor/aup4-annotation-interchange.ts',
		'src/common/editor/aup4-client.js',
		'src/common/editor/aup4-export-envelopes.js',
		'src/common/editor/aup4-master-controls.ts',
		'src/common/editor/aup4-native-label-tracks.ts',
		'src/common/editor/dawproject-archive.ts',
		'src/common/editor/archive-media-reader.ts',
		'src/common/editor/dawproject-export.ts',
		'src/common/editor/dawproject-export-routing-omissions.ts',
		'src/common/editor/dawproject-import.ts',
		'src/common/editor/dawproject-import-audio-clip.ts',
		'src/common/editor/dawproject-import-loops.ts',
		'src/common/editor/dawproject-import-scope.ts',
		'src/common/editor/dawproject-import-tempo.ts',
		'src/common/editor/ardour-import-audio-regions.ts',
		'src/common/editor/ardour-import-audio-views.ts',
		'src/common/editor/ardour-import-gain-curves.ts',
		'src/common/editor/ardour-import-mute-routing.ts',
		'src/common/editor/ardour-route-flags.ts',
		'src/common/editor/dawproject-xml.ts',
		'src/common/editor/fcpxml-import-markers.ts',
	]) {
		assert.ok(EDITOR_OPTIONAL_ARCHIVE_CHUNK_TEST.test(path), `${path} must be an archive implementation`);
		assert.equal(chunkGroupForModulePath(path), null, `${path} must stay behind its lazy action`);
	}
	assert.equal(
		chunkGroupForModulePath('node_modules/@zip.js/zip.js/index.js'),
		null,
		'ZIP must stay behind lazy archive import/export actions',
	);
	assert.equal(
		chunkGroupForModulePath('node_modules/@ffmpeg/ffmpeg/dist/esm/classes.js'),
		null,
		'FFmpeg client code must stay behind its existing dynamic runtime import',
	);
});
