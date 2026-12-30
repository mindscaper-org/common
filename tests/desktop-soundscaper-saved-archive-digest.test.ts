/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import filesystem, { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { ReadCapabilityStore } from '../desktop/file-capabilities.js';
import { exactOriginalFileIdentity } from '../desktop/original-file-identity.ts';
import { OriginalFileOverwriteStore } from '../desktop/original-file-overwrite.ts';
import { ProjectFileAssociations } from '../desktop/project-file-associations.ts';
import { AtomicSaveManager, SaveTargetStore } from '../desktop/save-targets.js';
import { acceptsFile } from '../desktop/validation.js';
import { createProjectStore } from '../src/common/editor/storage.js';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { allocateTestTempDirectory } from './helpers/test-temp-directory.ts';

test('a saved archive can authorize delivery after a temporary folder substitution', async context => {
	const root = await allocateTestTempDirectory('soundscaper-saved-archive-digest-');
	const owner = {};
	const reads = new ReadCapabilityStore();
	const targets = new SaveTargetStore();
	const originals = new OriginalFileOverwriteStore({ reads, targets, acceptsFile, cleanDisplayName: name => name, maximumCount: 10 });
	const saves = new AtomicSaveManager({ targets } as never);
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: context.name });
	context.after(async () => {
		originals.dispose();
		try { await Promise.all([reads.dispose(), saves.dispose(), store.close()]); }
		finally { await rm(root, { force: true, recursive: true }); }
	});
	const project = createSoundscaperProject({ id: 'delivery-archive-project', title: 'Saved collection' });
	const archive = await createSoundscaperScapeNativeRuntime().exportScapeProject(project, store);
	assert.ok(archive.blob);
	const bytes = new Uint8Array(await archive.blob.arrayBuffer());
	const expected = createHash('sha256').update('soundscaper-delivery-scape-file-v1\0').update(bytes).digest('hex');
	const folder = join(root, 'saved');
	const disconnected = join(root, 'disconnected');
	const otherFolder = join(root, 'other');
	const fileName = 'collection.sscape';
	const path = join(folder, fileName);
	await mkdir(folder);
	await mkdir(otherFolder);
	await writeFile(join(otherFolder, fileName), bytes);
	const target = await originals.registerProjectSave(path, { owner });
	const writer = await saves.begin({ targetId: target.id, owner, size: bytes.byteLength });
	await saves.writeChunk({ owner, writeId: writer.writeId, offset: 0, bytes });
	await saves.finish(writer.writeId, { owner });
	const registryPath = join(root, 'associations.json');
	await new ProjectFileAssociations(registryPath, originals).remember(project.id, target.originalFile.id, 'a'.repeat(64), owner);
	const registry = new ProjectFileAssociations(registryPath, originals);
	await registry.load();
	const lstat = filesystem.lstat;
	const originalIdentity = exactOriginalFileIdentity(await lstat(path, { bigint: true }));
	let substituted = false;
	const substitute = context.mock.method(filesystem, 'lstat', async (...args: Parameters<typeof lstat>) => {
		const details = await lstat(...args);
		if (args[0] === path && !substituted) {
			substituted = true;
			await rename(folder, disconnected);
			await rename(otherFolder, folder);
		}
		return details;
	});
	syncBuiltinESMExports();
	try { assert.equal(await registry.deliveryDigest(project.id), null); }
	finally { substitute.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(substituted, true);
	assert.notDeepEqual(exactOriginalFileIdentity(await lstat(path, { bigint: true })), originalIdentity);
	assert.equal(await registry.deliveryDigest(project.id), null, 'an equally sized different file remains refused');
	await rename(folder, otherFolder);
	await rename(disconnected, folder);
	assert.deepEqual(exactOriginalFileIdentity(await lstat(path, { bigint: true })), originalIdentity);

	const open = context.mock.method(filesystem, 'open');
	syncBuiltinESMExports();
	const current = () => registry.deliveryDigest(project.id);
	try {
		assert.deepEqual(await Promise.all([current(), current()]), [expected, expected]);
		assert.equal(await current(), expected);
		assert.equal(open.mock.calls.filter(({ arguments: [name] }) => name === path).length, 1);
	} finally { open.mock.restore(); syncBuiltinESMExports(); }
});
