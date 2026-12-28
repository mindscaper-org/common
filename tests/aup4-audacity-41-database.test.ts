/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { decodeAup4ProjectTree } from '../src/common/editor/aup4-conversion.js';
import {
	prepareAudacitySerializedDatabase, prepareAup4PortableExport, readAup4SampleBlock, upgradeAudacityProjectDatabase,
} from '../src/common/editor/aup4-database.js';
import { validateAudacityProjectDatabase } from '../src/common/editor/aup4-database-validation.js';
import { createAup4SnapshotWrites } from '../src/common/editor/aup4-worker-snapshot.js';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { AUP4_AUDACITY_41_NATIVE_SHA256, audacity41NativeFixture } from './fixtures/aup4-audacity-41-native.ts';
import { SQL } from './helpers/aup4-database-harness.js';

const database41 = 0x04010001;

test('opens a native Audacity 4.1 project with exact stereo audio and the original profile', async () => {
	const bytes = audacity41NativeFixture();
	assert.equal(createHash('sha256').update(bytes).digest('hex'), AUP4_AUDACITY_41_NATIVE_SHA256);
	const database = new SQL.Database(prepareAudacitySerializedDatabase(bytes));
	try {
		const result = upgradeAudacityProjectDatabase(database);
		assert.equal(result.upgraded, false);
		assert.equal(result.fromVersion, database41);
		assert.equal(result.toVersion, database41);
		const { validation } = result;
		assert.equal(validation.readOnly, false);
		assert.equal(validation.xmlVersion, '2.0.0');
		assert.equal(validation.summary?.audioTrackCount, 2);
		assert.equal(validation.summary?.labelTrackCount, 1);
		assert.equal(validation.references?.distinctSampleBlockCount, 2);
		assert.ok(validation.document);
		const { project, sources } = await decodeAup4ProjectTree(validation.document.root,
			(blockId: number) => Promise.resolve(readAup4SampleBlock(database, blockId)), { projectId: 'native-beta-test', title: 'Native beta' });
		assert.deepEqual(project.tracks.map(({ name }) => name), ['Soundscaper stereo']);
		assert.deepEqual(project.clips.map(({ title, pitchCents }) => [title, pitchCents]), [['Pitched stereo clip', 300]]);
		assert.equal(sources[0].sampleRate, 48_000);
		assert.deepEqual(sources[0].channels, [
			Float32Array.of(0, 0.125, -0.25, 0.5, -0.75, 1, -0.5, 0.25, 0.0625, -0.125, 0.375, -0.625, 0.875, -1, 0.5, 0),
			Float32Array.of(0.5, -0.375, 0.25, -0.125, 0, 0.125, -0.25, 0.375, -0.5, 0.625, -0.75, 0.875, -1, 0.75, -0.5, 0.25),
		]);
	} finally { database.close(); }
});

test('validates the full Audacity 4.1 schema and refuses an unknown later version', () => {
	const database = new SQL.Database(prepareAudacitySerializedDatabase(audacity41NativeFixture()));
	try {
		database.run('CREATE VIEW unexpected_view AS SELECT id FROM project');
		assert.throws(() => validateAudacityProjectDatabase(database), { code: 'UNSAFE_SCHEMA' });
		database.run('DROP VIEW unexpected_view');
		database.run('PRAGMA user_version = 67174402');
		assert.throws(() => validateAudacityProjectDatabase(database), { code: 'NEWER_DATABASE' });
	} finally { database.close(); }
});

test('certifies the Audacity 4.1 database only for an explicitly selected export profile', () => {
	const database = new SQL.Database(prepareAudacitySerializedDatabase(audacity41NativeFixture()));
	try {
		assert.throws(() => prepareAup4PortableExport(database), { code: 'UNSUPPORTED_SCHEMA' });
		assert.equal(prepareAup4PortableExport(database, { userVersion: database41 }).userVersion, database41);
	} finally { database.close(); }
});

test('a later snapshot keeps the 4.1 profile of an open database with native history', () => {
	const database = new SQL.Database(prepareAudacitySerializedDatabase(audacity41NativeFixture()));
	try {
		const projectId = 'native-beta-test';
		const entry = { projectId, database, targetGeneration: 'aup4', aup4UserVersion: database41 };
		const writer = createAup4SnapshotWrites({ requireWritableProject: () => entry });
		const context = { id: 'snapshot', checkCancelled() {}, progress() {} };
		const project = createCurrentAudioEditorProject({ id: projectId, sampleRate: 48_000 });
		const { snapshotId } = writer.begin({ projectId, project, autosave: false }, context);
		writer.finalize({ projectId, snapshotId }, context);
		assert.equal(prepareAup4PortableExport(database, { userVersion: database41 }).userVersion, database41);
		assert.equal(entry.aup4UserVersion, database41);
	} finally { database.close(); }
});
