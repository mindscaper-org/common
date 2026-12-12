/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectComposition } from '../src/common/editor/controller/document/native-project-composition.ts';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { EditorDisposedError } from '../src/common/editor/controller/shared/lifecycle.ts';
import { createEditorTaskProgressCoordinator } from '../src/common/editor/controller/shared/task-progress.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { exportScapeProject, importScapeProject } from '../src/common/editor/scape-project.js';
import { createProjectStore } from '../src/common/editor/storage.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { nativeSidecarFixture } from './helpers/framescaper-native-sidecar-fixture.ts';
import { retainNativeScapeArchive } from '../src/common/editor/controller/document/internal/native-project/native-scape-retention.ts';
import { copyFutureScapeArchive } from '../src/common/editor/scape-archive-copy.ts';
import { createScapeArchiveByteSource, type ScapeArchiveByteSource } from '../src/common/scape/archive-byte-source.ts';
import { SCAPE_WEB_CORE_BLOB_MAXIMUM_BYTES } from '../src/common/editor/scape-export-estimate.ts';
import { createDesktopScapeArchiveByteSource, createRetainedDesktopScapeArchiveByteSource, isDesktopScapeArchiveByteSource } from '../src/common/editor/desktop-scape-archive-byte-source.ts';
import type { ScapeProjectInput } from '../src/common/editor/scape-project-input.ts';
import { deferred } from './helpers/async-test-control.ts';

for (const desktop of [false, true]) {
	test(`ordinary foreign-product ${desktop ? 'native' : 'browser'} File Open retains exact bytes for Save As`, async (context) => {
		const store = createProjectStore({ indexedDB: null, databaseName: `opaque-copy-${crypto.randomUUID()}` });
		context.after(async () => { await store.close(); });
		const exported = await exportScapeProject(createSoundscaperProject({}), store);
		assert.ok(exported.blob);
		const bytes = new Uint8Array(await exported.blob.arrayBuffer());
		const native = desktop ? await nativeSidecarFixture('ordinary.sscape', bytes) : null;
		if (native) context.after(native.close);
		const saved: Blob[] = [];
		const copyInputs: ScapeProjectInput[] = [];
		const fixture = createFixture({
			importScapeProject: async (input, _store, options) => await importScapeProject(input, store, {
				...options, currentProjectSchemaFamily: 'framescaper',
			}),
			exportScapeProject: async () => { throw new Error('Do not serialize the opaque foreign project.'); },
			hasMissingTimelineSources: () => { throw new Error('Do not inspect the opaque foreign sources.'); },
		});
		const service = createNativeProjectComposition({
			...fixture.runtime, currentProjectSchemaFamily: 'framescaper', projectFileExtension: '.fscape',
			copyFutureScapeArchive: async (input, write, options) => {
				copyInputs.push(input);
				return await copyFutureScapeArchive(input, write, { ...options, currentProjectSchemaFamily: 'framescaper' });
			},
			taskProgress: createEditorTaskProgressCoordinator(),
			copy: { ...fixture.runtime.copy, projectSaving: 'Saving' },
			fileService: { ...fixture.runtime.fileService, isDesktop: desktop, saveFile: async (request) => {
				saved.push(request.blob); return { size: request.blob.size };
			} },
		});
		context.after(async () => { await service.dispose(); });
		let nativeSource: ScapeArchiveByteSource | undefined;
		if (native) {
			const fileService = createAudioEditorFileService({ bridge: native.bridge, fetch: native.fetch });
			const descriptors = await fileService.chooseFiles({ purpose: 'project' });
			nativeSource = await fileService.withScapeReadDescriptor(descriptors[0], {}, async (source: ScapeArchiveByteSource) => {
				await service.openScape(source); return source;
			});
			assert.equal(native.releases.length, 1);
		} else await service.openScape(new File([exported.blob], 'ordinary.sscape'));
		fixture.state.readOnly = true;
		await service.saveScape({ saveCopy: true });
		assert.equal(saved.length, 1);
		assert.deepEqual(new Uint8Array(await saved[0]!.arrayBuffer()), bytes);
		if (native) {
			assert.equal(copyInputs.length, 1);
			const original = nativeSource;
			const [retained] = copyInputs;
			assert.ok(isDesktopScapeArchiveByteSource(original));
			assert.ok(isDesktopScapeArchiveByteSource(retained));
			assert.notStrictEqual(original, retained);
			assert.equal(retained.maximumReadBytes, original.maximumReadBytes);
			assert.deepEqual(await retained.read({ offset: 0, length: 2 }), bytes.slice(0, 2));
			await assert.rejects(original.read({ offset: 0, length: 2 }), /range read failed/iu);
		} else assert.equal(copyInputs.length, 1);
	});
}

test('closing the editor during opaque archive handoff releases the retained copy source', async (context) => {
	const store = createProjectStore({ indexedDB: null, databaseName: `retired-opaque-${crypto.randomUUID()}` });
	context.after(async () => { await store.close(); });
	const exported = await exportScapeProject(createSoundscaperProject({}), store);
	assert.ok(exported.blob);
	const archive = await nativeSidecarFixture('outgoing.sscape', new Uint8Array(await exported.blob.arrayBuffer()));
	context.after(archive.close);
	const native = createAudioEditorFileService({ bridge: archive.bridge, fetch: archive.fetch });
	const fixture = createFixture({ importScapeProject: (input, _store, options) => importScapeProject(input, store, {
		...options, currentProjectSchemaFamily: 'framescaper',
	}) });
	const activated = deferred<void>();
	const publish = deferred<void>();
	const copyId = 'c'.repeat(48);
	const protectedSources: string[] = [], released: string[] = [];
	const service = createNativeProjectService({ ...fixture.runtime,
		fileService: { ...fixture.runtime.fileService, isDesktop: true,
			protectProjectCopySource: () => { protectedSources.push(copyId); return Promise.resolve(copyId); },
			releaseOriginalFile: id => { released.push(id); },
		},
		async switchProject(project, options) {
			await fixture.runtime.switchProject(project, options);
			activated.resolve();
			await publish.promise;
		},
	});
	const [descriptor] = await native.chooseFiles({ purpose: 'project' });
	const opening = native.withScapeReadDescriptor(descriptor, {}, (source: ScapeArchiveByteSource) => service.openScape(source));
	const rejected = assert.rejects(opening, EditorDisposedError);
	await activated.promise;
	assert.deepEqual(protectedSources, [copyId]);
	fixture.lifetime.beginDisposal();
	await service.dispose();
	publish.resolve();
	await rejected;
	assert.deepEqual(released, [copyId]);
	assert.equal(archive.releases.length, 1);
});

test('native opaque retention keeps bounded exact bytes and releases its owned staging', async (context) => {
	const store = createProjectStore({ indexedDB: null, databaseName: `retained-bytes-${crypto.randomUUID()}` });
	context.after(async () => { await store.close(); });
	const exported = await exportScapeProject(createSoundscaperProject({}), store);
	assert.ok(exported.blob);
	const archive = exported.blob;
	const reads: number[] = [];
	const input = createScapeArchiveByteSource({ size: archive.size, maximumReadBytes: 64,
		read: async ({ offset, length }) => {
			reads.push(length); return new Uint8Array(await archive.slice(offset, offset + length).arrayBuffer());
		},
	});
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let cleaned = 0;
	let aborted = 0;
	const retained = await retainNativeScapeArchive({ scapeMimeType: archive.type }, input, {
		projectId: 'project', manifest: {}, signal: new AbortController().signal, assertCurrent: () => undefined,
		createSink: async () => ({ persistent: true,
			write: async (chunk) => { chunks.push(Uint8Array.from(chunk as Uint8Array)); },
			close: async (type) => new Blob(chunks, { type }), remove: async () => { cleaned += 1; },
			abort: async () => { aborted += 1; },
		}),
	});
	assert.ok(reads.length > 1);
	assert.ok(reads.every((length) => length <= 64));
	assert.equal(retained.copySource, undefined, 'ordinary byte sources gain no desktop admission');
	assert.throws(() => createRetainedDesktopScapeArchiveByteSource(input, archive), /admitted desktop Scape source/u);
	assert.deepEqual(await retained.archive.arrayBuffer(), await archive.arrayBuffer());
	assert.equal(cleaned, 0);
	assert.equal(aborted, 0);
	await retained.cleanup?.();
	assert.equal(cleaned, 1);
});

test('opaque retention keeps the existing whole-Blob warning before reading a large nonpersistent input', async () => {
	let reads = 0;
	let aborted = 0;
	const input = createScapeArchiveByteSource({ size: SCAPE_WEB_CORE_BLOB_MAXIMUM_BYTES + 1,
		read: () => { reads += 1; throw new Error('No read before large-file admission.'); },
	});
	await assert.rejects(retainNativeScapeArchive({ scapeMimeType: 'application/zip' }, input, {
		projectId: 'project', manifest: {}, signal: new AbortController().signal, assertCurrent: () => undefined,
		createSink: async () => ({ persistent: false, write: async () => undefined,
			close: async () => new Blob(), remove: async () => undefined, abort: async () => { aborted += 1; },
		}),
	}), { name: 'FileSizeWarningRequiredError' });
	assert.equal(reads, 0);
	assert.equal(aborted, 1);
});

test('opaque retention aborts staging after source cancellation and checks ownership before publication', async () => {
	for (const cancellation of [false, true]) {
		const abort = new AbortController();
		const lostOwnership = new Error('Project changed during archive copy.');
		let copied = false;
		let aborted = 0;
		const input = createScapeArchiveByteSource({ size: 1, read: () => Uint8Array.of(1) });
		await assert.rejects(retainNativeScapeArchive({ scapeMimeType: 'application/zip' }, input, {
			projectId: 'project', manifest: {}, signal: abort.signal,
			assertCurrent: () => { if (copied && !cancellation) throw lostOwnership; },
			createSink: async () => ({ persistent: true, write: async () => {
				copied = true; if (cancellation) abort.abort(lostOwnership);
			},
				close: async () => new Blob([Uint8Array.of(1)]), remove: async () => undefined,
				abort: async () => { aborted += 1; },
			}),
		}), (error: unknown) => error === lostOwnership);
		assert.equal(aborted, 1);
	}
});

test('opaque archive retention refuses an already cancelled browser Blob', async () => {
	const reason = new DOMException('The project open was cancelled.', 'AbortError');
	await assert.rejects(retainNativeScapeArchive({ scapeMimeType: 'application/zip' }, new Blob([Uint8Array.of(1)]), {
		projectId: 'project', manifest: {}, signal: AbortSignal.abort(reason), assertCurrent: () => undefined,
	}), error => error === reason);
});

test('opaque archive retention cancels its late sink before requesting a desktop copy source', async () => {
	const opening = deferred<void>();
	const created = deferred<void>();
	const abort = new AbortController();
	const reason = new DOMException('The project open was cancelled.', 'AbortError');
	const input = createDesktopScapeArchiveByteSource({ url: 'soundscaper-app://read/holding', size: 1 }, {
		fetch: () => assert.fail('A retired archive must not issue a range read.'),
	});
	const fixture = createFixture();
	let protectionRequests = 0;
	let abortedSinks = 0;
	const retaining = retainNativeScapeArchive({ scapeMimeType: 'application/zip',
		fileService: { ...fixture.runtime.fileService, isDesktop: true,
			protectProjectCopySource: () => { protectionRequests += 1; return Promise.resolve('b'.repeat(48)); } },
	}, input, {
		projectId: 'project', manifest: {}, signal: abort.signal, assertCurrent: () => undefined,
		async createSink() {
			opening.resolve();
			await created.promise;
			return { persistent: true, write: async () => assert.fail('A retired archive must not stage bytes.'),
				close: async () => assert.fail('A retired archive must not be published.'),
				remove: async () => undefined, abort: async () => { abortedSinks += 1; } };
		},
	});
	const rejected = assert.rejects(retaining, error => error === reason);
	await opening.promise;
	abort.abort(reason);
	created.resolve();
	await rejected;
	assert.equal(abortedSinks, 1);
	assert.equal(protectionRequests, 0);
});
