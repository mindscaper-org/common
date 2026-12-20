/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { createScapeArchiveManifest } from '../src/common/editor/scape-archive-manifest.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { deferred, waitFor } from './helpers/async-test-control.ts';
import { rewriteScapeProjectDocument } from './helpers/scape-archive-rewrite.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const signal = new AbortController().signal;

test('opaque Save Copy finishes before its selected browser file is read and exports the committed members', async context => {
	const releaseFirst = deferred<void>();
	let reads = 0;
	const fixture = await prepareFixture(context, { async beforeRead() {
		reads += 1;
		if (reads === 1) await releaseFirst.promise;
	} });
	const saving = fixture.controller.actions.project.saveScape({ saveCopy: true });
	try {
		let completed = false;
		void saving.then(() => { completed = true; }, () => undefined);
		await waitFor(() => completed, 'Save Copy receipt while its first file read is held');
		const receipt = await saving;
		assert.ok('method' in receipt && receipt.method === 'file-system-access');
		await waitFor(() => reads === 1, 'readback through the selected handle');
		assert.equal(fixture.controller.getSnapshot().archiveManifest?.manifest, undefined);
		assert.deepEqual(await readFile(fixture.paths[0]!), Buffer.from(await fixture.future.arrayBuffer()));

		await fixture.controller.actions.project.saveScape({ saveCopy: true });
		await waitFor(() => Boolean(fixture.controller.getSnapshot().archiveManifest?.manifest), 'current Save Copy checksums');
		assert.equal(reads, 2);
		const expected = await createScapeArchiveManifest(await savedFile(fixture.paths[1]!), { signal });
		assert.deepEqual(fixture.controller.getSnapshot().archiveManifest?.manifest?.members, expected.members);
		assert.equal(fixture.controller.getSnapshot().archiveManifest?.fileName, 'Selected Copy 2.sscape');
	} finally { releaseFirst.resolve(); await saving; }
});

test('opaque Save Copy withholds a report when another valid same-size archive is observed at the browser destination', async context => {
	const fixture = await prepareFixture(context, { replace: true });
	const committed = await fixture.controller.actions.project.saveScape({ saveCopy: true });
	assert.ok('method' in committed && committed.method === 'file-system-access');
	assert.equal(committed.size, fixture.future.size);
	assert.deepEqual(fixture.committed[0], Buffer.from(await fixture.future.arrayBuffer()));
	const actual = await savedFile(fixture.paths[0]!);
	assert.equal(actual.size, fixture.future.size);
	const [source, replacement] = await Promise.all([
		createScapeArchiveManifest(fixture.future, { signal }), createScapeArchiveManifest(actual, { signal }),
	]);
	assert.notDeepEqual(source.members, replacement.members);
	await waitFor(() => fixture.controller.getSnapshot().archiveManifest?.unavailableLocalization?.key
		=== 'ui.projectMedia.archiveUnreadable', 'mismatched destination checksum state');
	assert.equal((await fixture.controller.actions.media.saveArchiveManifest()).saved, false);
	assert.equal(fixture.controller.getSnapshot().readOnly, true);
});

test('opaque browser download retains the checksums of the immutable Blob used for publication', async context => {
	const fixture = await prepareFixture(context);
	const result = await fixture.controller.actions.project.saveScape({ saveCopy: true, useFileSystemAccess: false });
	assert.ok('method' in result && result.method === 'blob');
	assert.ok(result.blob instanceof Blob);
	assert.deepEqual(await result.blob.arrayBuffer(), await fixture.future.arrayBuffer());
	const expected = await createScapeArchiveManifest(result.blob, { signal });
	assert.deepEqual(fixture.controller.getSnapshot().archiveManifest?.manifest?.members, expected.members);
	assert.deepEqual(fixture.paths, []);
});

async function prepareFixture(context: TestContext, controls: Readonly<{ replace?: boolean; beforeRead?: () => Promise<void> }> = {}) {
	const directory = await mkdtemp(join(tmpdir(), 'soundscaper-opaque-copy-'));
	context.after(async () => { await rm(directory, { recursive: true, force: true }); });
	const paths: string[] = [], committed: Buffer[] = [];
	let replacement: Blob | null = null;
	const fileService = createAudioEditorFileService({ scope: { async showSaveFilePicker() {
		const name = `Selected Copy ${paths.length + 1}.sscape`;
		const path = join(directory, name);
		paths.push(path);
		return {
			name,
			async createWritable() {
				const handle = await open(path, 'w');
				return {
					async write(bytes: Uint8Array) { await handle.write(bytes); },
					async close() {
						await handle.close();
						committed.push(await readFile(path));
						if (!replacement) return;
						const next = `${path}.new`;
						await writeFile(next, new Uint8Array(await replacement.arrayBuffer()));
						await rename(next, path);
					},
					async abort() { await handle.close(); },
				};
			},
			async getFile() {
				const file = await savedFile(path);
				await controls.beforeRead?.();
				return file;
			},
		};
	} } });
	const archive = createSoundscaperScapeNativeRuntime();
	const { controller, store } = await controllerSession(context, { fileService, scapeProjectRuntime: archive });
	assert.ok(controller.project);
	const original = await archive.exportScapeProject(controller.project, store);
	assert.ok(original.blob);
	const future = await rewriteScapeProjectDocument(original.blob, (project: Record<string, unknown>) => {
		project.schemaVersion = 2;
		project.opaqueValue = 'Archive A';
	});
	if (controls.replace) {
		replacement = await rewriteScapeProjectDocument(future, (project: Record<string, unknown>) => { project.opaqueValue = 'Archive B'; });
		assert.equal(replacement.size, future.size);
	}
	const opened = await controller.actions.project.openScape(new File([future], 'Original.sscape'));
	assert.ok(opened);
	assert.equal(controller.getSnapshot().readOnly, true);
	return { controller, paths, committed, future };
}

async function savedFile(path: string): Promise<File> {
	return new File([Uint8Array.from(await readFile(path))], 'Selected Copy.sscape');
}
