/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseArchiveManifest } from '../src/common/editor/archive-manifest.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { createScapeArchiveManifest } from '../src/common/editor/scape-archive-manifest.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { deferred, settle, waitFor } from './helpers/async-test-control.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { rewriteScapeProjectDocument } from './helpers/scape-archive-rewrite.js';

const NAME = 'Committed project.sscape';
const TITLE = 'First interview';

test('Soundscaper saves checksums independently read from its selected streamed archive', async context => {
	const fixture = await prepareSaveFixture(context);
	const { controller } = fixture;
	assert.ok(!(await controller.actions.project.saveAs()).cancelled);
	assert.equal(fixture.readbacks(), 1);
	const written = await fixture.writtenFile();
	const expected = await createScapeArchiveManifest(written, {
		projectTitle: TITLE, signal: new AbortController().signal,
	});
	assert.equal(expected.members.length, 3);
	assert.ok(expected.members.some(member => member.path.startsWith('audio/')));
	await waitFor(() => Boolean(controller.getSnapshot().archiveManifest?.manifest), 'finished archive checksums');
	assert.deepEqual(controller.getSnapshot().archiveManifest?.manifest, expected);
	assert.equal((await controller.actions.media.saveArchiveManifest()).saved, true);
	assert.equal(fixture.downloads.length, 1);
	assert.deepEqual(parseArchiveManifest(await fixture.downloads[0]!.text()), expected);
});

test('a same-size different project read from the selected destination cannot become its checksums', async context => {
	const fixture = await prepareSaveFixture(context, {
		async read(written) {
			const other = await rewriteScapeProjectDocument(written, (project: Record<string, unknown>) => {
				project.title = 'Later interview';
			});
			assert.equal(other.size, written.size, 'the replacement must pass the committed file size guard');
			return new File([other], written.name);
		},
	});
	assert.ok(!(await fixture.controller.actions.project.saveAs()).cancelled);
	assert.equal(fixture.readbacks(), 1);
	await waitFor(() => Boolean(fixture.controller.getSnapshot().archiveManifest), 'replacement readback refusal');
	const record = fixture.controller.getSnapshot().archiveManifest;
	assert.ok(record);
	assert.equal(record.manifest, null);
	assert.equal(record.unavailableLocalization?.key, 'ui.projectMedia.archiveUnreadable');
	assert.match(record.unavailable ?? '', /failed SHA-256 verification/u);
	assert.equal((await fixture.controller.actions.media.saveArchiveManifest()).saved, false);
});

test('readback failure leaves the successfully saved file available for ordinary Open', async context => {
	const fixture = await prepareSaveFixture(context, {
		read() { throw new DOMException('The user revoked read permission.', 'NotAllowedError'); },
	});
	const { controller } = fixture;
	assert.ok(!(await controller.actions.project.saveAs()).cancelled);
	assert.equal(fixture.readbacks(), 1);
	await waitFor(() => Boolean(controller.getSnapshot().archiveManifest), 'unavailable checksum evidence');
	const record = controller.getSnapshot().archiveManifest;
	assert.ok(record);
	assert.equal(record.manifest, null);
	assert.equal(record.unavailableLocalization?.key, 'ui.projectMedia.archiveUnreadable');
	assert.match(record.unavailable ?? '', /revoked read permission/u);
	const fresh = await controllerSession(context, { scapeProjectRuntime: createSoundscaperScapeNativeRuntime() });
	const reopened = await fresh.controller.actions.project.openScape(await fixture.writtenFile(), { recover: false });
	assert.equal(reopened?.project.title, TITLE);
	assert.deepEqual(reopened?.project.sources.map(source => source.name), ['Voice.wav']);
});

test('a write-only selected destination keeps the honest streamed status', async context => {
	const fixture = await prepareSaveFixture(context, { writeOnly: true });
	assert.ok(!(await fixture.controller.actions.project.saveAs()).cancelled);
	assert.ok((await fixture.writtenFile()).size > 0);
	assert.equal(fixture.readbacks(), 0);
	const record = fixture.controller.getSnapshot().archiveManifest;
	assert.ok(record);
	assert.equal(record.manifest, null);
	assert.equal(record.unavailableLocalization?.key, 'ui.projectMedia.archiveStreamed');
});

test('Save As finishes with its readback still held and the newer save owns the checksums', async context => {
	const entered = deferred<void>();
	const resume = deferred<void>();
	const released = deferred<void>();
	let paused = false;
	const { controller } = await prepareSaveFixture(context, {
		async read(written) {
			if (!paused) {
				paused = true;
				entered.resolve();
				await resume.promise;
				released.resolve();
			}
			return written;
		},
	});
	let saved = false;
	const first = controller.actions.project.saveAs().then(result => { saved = true; return result; });
	try {
		await entered.promise;
		await waitFor(() => saved, 'Save As to finish before the selected file returns');
		assert.ok(!(await first).cancelled);
		assert.equal(controller.getSnapshot().archiveManifest, null);
		await controller.actions.project.rename('Later interview');
		const second = await controller.actions.project.saveScape();
		assert.ok(!second.cancelled);
		await waitFor(() => controller.getSnapshot().archiveManifest?.manifest?.projectTitle === 'Later interview', 'new archive checksums');
	} finally {
		resume.resolve();
		await first;
	}
	await released.promise;
	await settle();
	assert.equal(controller.getSnapshot().archiveManifest?.manifest?.projectTitle, 'Later interview');
});

test('closing a project abandons its pending selected-file read without hashing the late File', async context => {
	const entered = deferred<void>();
	const resume = deferred<void>();
	const released = deferred<void>();
	let binaryReads = 0;
	const { controller } = await prepareSaveFixture(context, {
		async read(written) {
			entered.resolve();
			await resume.promise;
			const slice = written.slice.bind(written);
			written.slice = (...args) => { binaryReads += 1; return slice(...args); };
			released.resolve();
			return written;
		},
	});
	const projectId = controller.project?.id;
	assert.ok(projectId);
	const saving = controller.actions.project.saveAs();
	try {
		await entered.promise;
		assert.ok(!(await saving).cancelled);
		assert.equal((await controller.actions.project.close(projectId, { discard: true })).closed, true);
	} finally {
		resume.resolve();
		await saving;
	}
	await released.promise;
	await settle(3);
	assert.equal(binaryReads, 0);
	assert.equal(controller.getSnapshot().archiveManifest, null);
});

async function prepareSaveFixture(context: TestContext, options: Readonly<{
	writeOnly?: boolean;
	read?: (written: File) => File | Promise<File>;
}> = {}) {
	const directory = await mkdtemp(join(tmpdir(), 'soundscaper-streamed-readback-'));
	context.after(async () => { await rm(directory, { recursive: true, force: true }); });
	const path = join(directory, NAME);
	let committed = false;
	let readbacks = 0;
	const downloads: Blob[] = [];
	async function writtenFile() {
		assert.equal(committed, true, 'read the granted destination only after its staged writer closed');
		return new File([Uint8Array.from(await readFile(path))], NAME);
	}
	const target = {
		name: NAME,
		async createWritable() {
			const handle = await open(path, 'w');
			return {
				async write(bytes: Uint8Array | { position: number; data: Uint8Array }) {
					if (bytes instanceof Uint8Array) await handle.write(bytes);
					else await handle.write(bytes.data, 0, bytes.data.length, bytes.position);
				},
				async close() { await handle.close(); committed = true; },
				async abort() { await handle.close(); },
			};
		},
		...(options.writeOnly ? {} : { async getFile() {
			readbacks += 1;
			assert.equal(this, target);
			const written = await writtenFile();
			return options.read ? options.read(written) : written;
		} }),
	};
	const fileService = createAudioEditorFileService({ scope: {
		showSaveFilePicker: async () => target,
		URL: { createObjectURL(blob: Blob) { downloads.push(blob); return 'blob:manifest'; } },
		document: { createElement: () => ({ click() {}, remove() {} }) },
		setTimeout: (callback: () => void) => callback(),
	} });
	const runtime = createSoundscaperScapeNativeRuntime();
	const { controller } = await controllerSession(context, { fileService, scapeProjectRuntime: runtime });
	await controller.actions.project.rename(TITLE);
	const audio = new File([Uint8Array.from(encodeWav([new Float32Array(2_400).fill(.25)], { sampleRate: 48_000, float: true }))], 'Voice.wav');
	await controller.actions.project.importFiles([audio], { destination: 'timeline' });
	return { controller, downloads, writtenFile, readbacks: () => readbacks };
}
