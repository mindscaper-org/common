/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { IPC } from '../desktop/constants.js';
import { ReadCapabilityStore } from '../desktop/file-capabilities.js';
import { registerFileCapabilityIpc } from '../desktop/main-file-capability-ipc.mjs';
import { OriginalFileOverwriteStore } from '../desktop/original-file-overwrite.ts';
import { ProjectFileAssociations } from '../desktop/project-file-associations.ts';
import { createFinishWritePreload } from '../desktop/project-saving-preload.ts';
import { createProtocolHandler } from '../desktop/protocol.js';
import { AtomicSaveManager, SaveTargetStore } from '../desktop/save-targets.js';
import { acceptsFile } from '../desktop/validation.js';
import { parseArchiveManifest } from '../src/common/editor/archive-manifest.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { createScapeArchiveManifest } from '../src/common/editor/scape-archive-manifest.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import type { ScapeArchiveByteSource } from '../src/common/scape/archive-byte-source.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { deferred, waitFor } from './helpers/async-test-control.ts';
import { rewriteScapeProjectDocument } from './helpers/scape-archive-rewrite.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { allocateTestTempDirectory } from './helpers/test-temp-directory.ts';

const TITLE = 'Desktop committed interview';
const signal = new AbortController().signal;

test('Desktop protected Save Copy verifies its newly committed range after releasing the original read', async context => {
	const fixture = await prepareFixture(context, { verifyForeignOwner: true });
	const original = await openOpaqueDesktopProject(fixture);
	await assert.rejects(() => fixture.invoke(IPC.chooseSaveTarget, {
		purpose: 'project-copy', suggestedName: 'Original.sscape', projectCopySourceId: original.protection,
	}, {}), /owner|invalid|unavailable/iu);
	const receipt = await fixture.controller.actions.project.saveScape({ saveCopy: true });
	assert.ok('method' in receipt && receipt.method === 'desktop');
	assert.equal('scapeReadback' in receipt, false);
	assert.ok(fixture.receipts[0]?.scapeReadback);
	const readId = fixture.receipts[0].scapeReadback.id;
	await waitFor(() => Boolean(fixture.controller.getSnapshot().archiveManifest?.manifest), 'Desktop opaque copy checksums');
	const file = new Blob([Uint8Array.from(await readFile(fixture.paths.at(-1)!))]);
	assert.deepEqual(await file.arrayBuffer(), await original.archive.arrayBuffer());
	assert.deepEqual(await readFile(original.path), Buffer.from(await original.archive.arrayBuffer()));
	const expected = await createScapeArchiveManifest(file, { signal });
	assert.equal(expected.members.length, 3);
	assert.deepEqual(fixture.controller.getSnapshot().archiveManifest?.manifest?.members, expected.members);
	assert.ok(fixture.observedRanges.length > 0);
	assert.ok(fixture.observedRanges.every(value => /^bytes=\d+-\d+$/u.test(value ?? '')));
	assert.equal(fixture.reads.get(readId), null);
	assert.equal((await fixture.controller.actions.project.close(fixture.controller.project?.id, { discard: true })).closed, true);
});

test('closing a Desktop opaque tab before its committed copy acknowledgement releases the unused range', async context => {
	const entered = deferred<void>(), resume = deferred<void>();
	const fixture = await prepareFixture(context, { async beforeFinishReply() { entered.resolve(); await resume.promise; } });
	await openOpaqueDesktopProject(fixture);
	const saving = fixture.controller.actions.project.saveScape({ saveCopy: true });
	try {
		await entered.promise;
		const readback = fixture.receipts[0]?.scapeReadback;
		assert.ok(readback);
		assert.ok(fixture.reads.get(readback.id));
		const closing = await fixture.controller.actions.project.close(fixture.controller.project?.id, { discard: true });
		assert.equal(closing.closed, true);
		resume.resolve();
		const receipt = await saving;
		assert.ok('method' in receipt && receipt.method === 'desktop');
		await waitFor(() => fixture.reads.get(readback.id) === null, 'unused Desktop opaque Copy grant retirement');
		assert.deepEqual(fixture.observedRanges, []);
		assert.equal(fixture.controller.getSnapshot().archiveManifest, null);
	} finally { resume.resolve(); await saving; }
});

async function openOpaqueDesktopProject(fixture: Awaited<ReturnType<typeof prepareFixture>>) {
	const { controller, store, reads, fileService, owner, directory } = fixture;
	assert.ok(controller.project);
	const original = await createSoundscaperScapeNativeRuntime().exportScapeProject(controller.project, store);
	assert.ok(original.blob);
	const archive = await rewriteScapeProjectDocument(original.blob, (document: Record<string, unknown>) => {
		document.schemaVersion = 2;
		document.opaqueValue = 'Future archive';
	});
	const path = join(directory, 'Original.sscape');
	await writeFile(path, new Uint8Array(await archive.arrayBuffer()));
	const descriptor = await reads.registerScapeRangePath(path, { owner });
	const result = await fileService.withScapeReadDescriptor(descriptor, {}, (source: ScapeArchiveByteSource) => controller.actions.project.openScape(source));
	assert.ok(result);
	assert.equal(controller.getSnapshot().readOnly, true);
	assert.equal(reads.get(descriptor.id), null);
	assert.equal(fixture.copySources.length, 1);
	fixture.observedRanges.length = 0;
	return { archive, path, protection: fixture.copySources[0]! };
}

test('Desktop Save As exposes independently read checksums without carrying the archive as a Blob', async context => {
	const fixture = await prepareFixture(context, { verifyForeignOwner: true });
	const saved = await fixture.controller.actions.project.saveAs();
	assert.ok('method' in saved && saved.method === 'desktop');
	assert.equal('scapeReadback' in saved, false, 'the read lease is not part of the controller receipt');
	const committed = fixture.receipts[0];
	assert.ok(committed?.scapeReadback);
	assert.equal(committed.scapeReadback.originalFile, undefined);
	await waitFor(() => Boolean(fixture.controller.getSnapshot().archiveManifest?.manifest), 'desktop output checksums');
	const expected = await createScapeArchiveManifest(new Blob([Uint8Array.from(await readFile(fixture.paths[0]!))]), { signal, projectTitle: TITLE });
	assert.equal(expected.members.length, 3);
	assert.deepEqual(fixture.controller.getSnapshot().archiveManifest?.manifest, expected);
	assert.ok(fixture.observedRanges.length > 0);
	assert.ok(fixture.observedRanges.every(value => /^bytes=\d+-\d+$/u.test(value ?? '')));
	assert.equal(fixture.reads.get(committed.scapeReadback.id), null);
});

test('NP032: File checksum export acknowledges native Cancel and permits a successful retry', async context => {
	let cancelReport = true;
	const fixture = await prepareFixture(context, { cancelReport: () => cancelReport });
	const { controller, paths, receipts } = fixture;
	await controller.actions.project.saveAs();
	await waitFor(() => Boolean(controller.getSnapshot().archiveManifest?.manifest), 'desktop output checksums');
	const manifest = controller.getSnapshot().archiveManifest?.manifest;
	assert.ok(manifest);
	assert.deepEqual(await controller.actions.media.saveArchiveManifest(), { saved: false, reason: null });
	assert.equal(receipts.length, 1);
	cancelReport = false;
	assert.deepEqual(await controller.actions.media.saveArchiveManifest(), { saved: true, reason: null });
	assert.equal(receipts.length, 2);
	assert.deepEqual(parseArchiveManifest(await readFile(paths[1]!, 'utf8')), manifest);
	await controller.actions.project.create();
	assert.equal(controller.getSnapshot().archiveManifest, null);
	assert.equal((await controller.actions.media.saveArchiveManifest()).saved, false);
	assert.equal(receipts.length, 2);
});

test('Desktop Save stays usable when a same-size replacement lands before readback admission', async context => {
	const fixture = await prepareFixture(context);
	const register = fixture.reads.registerScapeRangePath.bind(fixture.reads);
	context.mock.method(fixture.reads, 'registerScapeRangePath', async (path: string, options: Parameters<typeof register>[1]) => {
		const swap = `${path}.replacement`;
		await writeFile(swap, await readFile(path));
		await rename(swap, path);
		return register(path, options);
	});
	const saved = await fixture.controller.actions.project.saveAs();
	assert.ok('method' in saved && saved.method === 'desktop');
	assert.equal(fixture.receipts[0]?.scapeReadback, null);
	assert.deepEqual(fixture.observedRanges, []);
	await waitFor(() => fixture.controller.getSnapshot().archiveManifest?.unavailableLocalization?.key === 'ui.projectMedia.archiveUnreadable', 'unavailable generation evidence');
	assert.equal((await fixture.controller.actions.media.saveArchiveManifest()).saved, false);
});

test('a Desktop range read failure retires the grant and leaves a valid published archive', async context => {
	const fixture = await prepareFixture(context, { async beforeRange() { throw new Error('The saved range is temporarily unreadable.'); } });
	const saved = await fixture.controller.actions.project.saveAs();
	assert.ok('method' in saved && saved.method === 'desktop');
	const descriptor = fixture.receipts[0]?.scapeReadback;
	assert.ok(descriptor);
	await waitFor(() => fixture.controller.getSnapshot().archiveManifest?.unavailableLocalization?.key === 'ui.projectMedia.archiveUnreadable', 'read error in checksum availability');
	assert.equal(fixture.reads.get(descriptor.id), null);
	const archive = new Blob([Uint8Array.from(await readFile(fixture.paths[0]!))]);
	assert.equal((await createScapeArchiveManifest(archive, { signal })).members.length, 3);
});

test('a Desktop exact-length save does not mint a streamed-project read descriptor', async context => {
	const fixture = await prepareFixture(context);
	const project = fixture.controller.project;
	assert.ok(project);
	const { blob } = await createSoundscaperScapeNativeRuntime().exportScapeProject(project, fixture.store);
	assert.ok(blob);
	const target = await fixture.invoke(IPC.chooseSaveTarget, { purpose: 'project', suggestedName: 'Exact.sscape' }) as { id: string };
	const session = await fixture.invoke(IPC.beginWrite, { targetId: target.id, size: blob.size }) as { writeId: string };
	const bytes = new Uint8Array(await blob.arrayBuffer());
	await fixture.invoke(IPC.writeChunk, { writeId: session.writeId, offset: 0, bytes });
	assert.deepEqual(await fixture.invoke(IPC.finishWrite, { writeId: session.writeId, scapeReadback: true }), { byteLength: bytes.byteLength });
});

for (const retireBy of ['close', 'new save'] as const) test(`Desktop checksum readback retires when replaced by ${retireBy}`, async context => {
	const entered = deferred<void>();
	const resume = deferred<void>();
	let blocked = false;
	const fixture = await prepareFixture(context, { async beforeRange() {
		if (blocked) return;
		blocked = true;
		entered.resolve();
		await resume.promise;
	} });
	const first = fixture.controller.actions.project.saveAs();
	try {
		await Promise.race([entered.promise, first.then(async () => {
			await waitFor(() => blocked, 'desktop checksum range read');
		})]);
		let saved = false;
		void first.then(() => { saved = true; }, () => undefined);
		await waitFor(() => saved, 'Desktop Save As receipt while first checksum range is held');
		const descriptor = fixture.receipts[0]?.scapeReadback;
		assert.ok(descriptor);
		assert.ok(fixture.reads.get(descriptor.id));
		if (retireBy === 'close') {
			assert.equal((await fixture.controller.actions.project.close(fixture.controller.project?.id, { discard: true })).closed, true);
			assert.equal(fixture.controller.getSnapshot().archiveManifest, null);
		} else {
			await fixture.controller.actions.project.rename('Newer desktop save');
			await fixture.controller.actions.project.saveAs();
			await waitFor(() => fixture.controller.getSnapshot().archiveManifest?.manifest?.projectTitle === 'Newer desktop save', 'newer checksums');
		}
		await waitFor(() => fixture.reads.get(descriptor.id) === null, 'retired Desktop read capability');
	} finally { resume.resolve(); await first; }
});

for (const retireBy of ['closing its tab', 'choosing a newer destination'] as const) test(`Desktop File Save drops a late receipt after ${retireBy}`, async context => {
	const entered = deferred<void>();
	const resume = deferred<void>();
	const fixture = await prepareFixture(context, { async beforeFinishReply(count) {
		if (count === 2) { entered.resolve(); await resume.promise; }
	} });
	const { controller } = fixture;
	await controller.actions.project.saveAs();
	await waitFor(() => Boolean(controller.getSnapshot().archiveManifest?.manifest), 'initial report');
	const projectId = controller.project?.id;
	assert.ok(projectId);
	await controller.actions.project.rename('Earlier File Save');
	const saving = controller.actions.project.saveFile();
	try {
		await Promise.race([entered.promise, saving.then(async () => {
			await waitFor(() => fixture.receipts.length >= 2, 'committed File Save receipt');
		})]);
		const earlier = fixture.receipts[1]?.scapeReadback;
		assert.ok(earlier);
		if (retireBy === 'closing its tab') {
			let closed = false;
			const close = controller.actions.project.close(projectId, { discard: true }).then(result => { closed = result.closed; });
			await waitFor(() => closed, 'close while the Main acknowledgement is held');
			await close;
		} else {
			await controller.actions.project.rename('Newer Save As');
			await controller.actions.project.saveAs();
			await waitFor(() => controller.getSnapshot().archiveManifest?.manifest?.projectTitle === 'Newer Save As', 'newer checksum evidence');
		}
		const rangesBeforeReply = fixture.observedRanges.length;
		resume.resolve();
		assert.equal(await saving, true, 'the earlier File Save was already committed');
		await waitFor(() => fixture.reads.get(earlier.id) === null, 'unused Desktop acknowledgement lease to be released');
		assert.equal(fixture.observedRanges.length, rangesBeforeReply);
		assert.equal(controller.getSnapshot().archiveManifest?.manifest?.projectTitle,
			retireBy === 'closing its tab' ? undefined : 'Newer Save As');
	} finally { resume.resolve(); await saving; }
});

async function prepareFixture(context: TestContext, controls: Readonly<{
	verifyForeignOwner?: boolean;
	cancelReport?: () => boolean;
	beforeRange?: () => Promise<void>;
	beforeFinishReply?: (count: number) => Promise<void>;
}> = {}) {
	const directory = await allocateTestTempDirectory('soundscaper-desktop-readback-');
	const owner = {};
	const reads = new ReadCapabilityStore(), targets = new SaveTargetStore(), saves = new AtomicSaveManager({ targets });
	const originals = new OriginalFileOverwriteStore({ reads, targets, acceptsFile, cleanDisplayName: name => name, maximumCount: 8 });
	const associations = new ProjectFileAssociations(join(directory, 'project-associations.json'), originals);
	context.after(async () => { originals.dispose(); await Promise.all([reads.dispose(), saves.dispose()]); await rm(directory, { recursive: true, force: true }); });
	const protocol = createProtocolHandler({ rendererRoot: directory, runtimeRoot: directory, readCapabilities: reads });
	const handlers = new Map<string, (event: unknown, value: unknown) => unknown>();
	const paths: string[] = [];
	registerFileCapabilityIpc({ channels: IPC, ownerFor: (event: object) => event,
		handle: (channel: string, operation: (event: unknown, value: unknown) => unknown) => { handlers.set(channel, operation); },
		desktopSmokeProbe: { resolveSavePath: () => null }, dialog: { async showSaveDialog(_window: unknown, { defaultPath }: { defaultPath: string }) {
			const report = defaultPath.endsWith('.json');
			if (report && controls.cancelReport?.()) return { canceled: true };
			const filePath = join(directory, `Committed ${paths.length + 1}.${report ? 'json' : 'sscape'}`);
			paths.push(filePath);
			return { filePath, canceled: false };
		} }, opaqueId: String, pendingOpenProjects: { dispatch() {} }, readCapabilities: reads,
		saveTargets: targets, saves, originalFiles: originals, windowFor: () => null });
	const invoke = async (channel: string, request?: unknown, sender = owner) => handlers.get(channel)!(sender, request);
	const finish = createFinishWritePreload({ invoke }, { opaqueId: String, readDescriptor: value => value });
	const observedRanges: (string | null)[] = [];
	const copySources: string[] = [];
	const receipts: Readonly<{ byteLength: number; scapeReadback?: Readonly<{ id: string; originalFile?: unknown }> | null }>[] = [];
	const fileOperations = ['chooseSaveTarget', 'beginWrite', 'writeChunk', 'abortWrite', 'releaseSaveTarget', 'releaseRead'] as const;
	const fileService = createAudioEditorFileService({
		fetch: async (url: string, init?: RequestInit) => {
			const request = new Request(url, init);
			observedRanges.push(request.headers.get('range'));
			await controls.beforeRange?.();
			return protocol(request);
		},
		bridge: {
			...Object.fromEntries(fileOperations.map(name => [name, (value: unknown) => invoke(IPC[name], value)])),
			async chooseSaveTarget(request: { readonly kind?: string; readonly projectCopySourceId?: string }) {
				const target = await invoke(IPC.chooseSaveTarget, request);
				if (request.kind === 'protect-project-copy-source' && typeof target === 'string') copySources.push(target);
				else if (copySources.length) assert.equal(request.projectCopySourceId, copySources[0]);
				return target;
			},
			async finishWrite(writeId: string, readback?: boolean) {
				const request = readback === true ? { writeId, scapeReadback: true } : writeId;
				if (controls.verifyForeignOwner) await assert.rejects(() => invoke(IPC.finishWrite, request, {}), /owner|invalid|unavailable/iu);
				const receipt = await finish(writeId, readback) as (typeof receipts)[number];
				receipts.push(receipt);
				await controls.beforeFinishReply?.(receipts.length);
				return receipt;
			},
			prepareOriginalOverwrite: (id: string, allowProjectSavePicker: boolean) => invoke(IPC.prepareOriginalOverwrite,
				allowProjectSavePicker ? { id, allowProjectSavePicker: true } : id),
			releaseOriginalFile: (id: string) => originals.release(id, { owner }),
			rememberProjectFile: ({ projectId, originalId, baseline }: { projectId: string; originalId: string | null; baseline: string }) =>
				associations.remember(projectId, originalId, baseline, owner),
			restoreProjectFile: (id: string) => associations.restore(id, owner),
		},
	});
	const { controller, store } = await controllerSession(context, { fileService, scapeProjectRuntime: createSoundscaperScapeNativeRuntime() });
	await controller.actions.project.rename(TITLE);
	const input = new Float32Array(2_400).fill(.25);
	await controller.actions.project.importFiles([new File([Uint8Array.from(encodeWav([input], { float: true, sampleRate: 48_000 }))],
		'Voice.wav', { type: 'audio/wav' })], { destination: 'timeline' });
	return { controller, copySources, directory, fileService, invoke, observedRanges, owner, paths, reads, receipts, store };
}
