/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { IPC } from '../desktop/constants.js';
import { ReadCapabilityStore } from '../desktop/file-capabilities.js';
import { registerFileCapabilityIpc } from '../desktop/main-file-capability-ipc.mjs';
import { OriginalFileOverwriteStore } from '../desktop/original-file-overwrite.ts';
import { ProjectFileAssociations } from '../desktop/project-file-associations.ts';
import { registerProjectSavingIpc } from '../desktop/project-saving-main-ipc.ts';
import { createProjectSavingPreload } from '../desktop/project-saving-preload.ts';
import { AtomicSaveManager, SaveTargetStore } from '../desktop/save-targets.js';
import type { TemporaryProjectStorage } from '../desktop/temporary-project-storage.ts';
import { acceptsFile } from '../desktop/validation.js';
import { createAudioEditorController } from '../src/common/editor/app.js';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { registerDesktopOriginalFile } from '../src/common/editor/desktop-original-file-port.ts';
import { errorDiagnosticMessage } from '../src/common/editor/error-diagnostic-message.ts';
import { pendingProjectFileAssociation } from '../src/common/editor/controller/document/internal/project-file-association-save.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createSoundscaperProjectRuntimeSelection } from '../src/soundscaper/editor-project-runtime-selection.ts';
import { createSoundscaperProjectStore } from '../src/soundscaper/editor-project-store.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { COPY, createMemoryEngine } from './helpers/audio-editor-controller-harness.js';
import { createMemoryFfmpeg } from './helpers/audio-editor-controller-fixtures.js';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { allocateTestTempDirectory } from './helpers/test-temp-directory.ts';

type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;

for (const persistent of [false, true]) test(`native File Save As acknowledges real publication with ${persistent ? 'persistent' : 'transient'} association failure`, async t => {
	const root = await allocateTestTempDirectory('scape-save-association-');
	const originalPath = join(root, 'Original.sscape'), destination = join(root, 'Copy.sscape');
	const nextDestination = join(root, 'After restart.sscape');
	const associationPath = join(root, 'associations.json'), backup = join(root, 'associations.backup.json');
	const reads = new ReadCapabilityStore(), targets = new SaveTargetStore(), saves = new AtomicSaveManager({ targets } as never);
	const originals = new OriginalFileOverwriteStore({ reads, targets, acceptsFile, cleanDisplayName: value => value, maximumCount: 8 });
	const indexedDB = createInstrumentedIndexedDB(), native = createSoundscaperScapeNativeRuntime();
	const project = createSoundscaperProject({ id: 'save-association', title: 'Original project' });
	let obstruction = false, choices = 0, writeCommits = 0, prompts = 0;
	let refuseStagedWrite = false;
	let savePath = destination;
	const attemptedAssociations: unknown[] = [];
	t.after(async () => {
		originals.dispose();
		await Promise.all([reads.dispose(), saves.dispose()]);
		await rm(root, { recursive: true, force: true });
	});

	const first = await launch();
	let originalBytes: Buffer;
	try {
		const exported = await native.exportScapeProject(project, first.store);
		assert.ok(exported.blob);
		originalBytes = Buffer.from(await exported.blob.arrayBuffer());
		await writeFile(originalPath, originalBytes);
		const selection = await reads.registerScapeRangePath(originalPath, { owner: first.owner });
		const original = await originals.registerRead(selection.id, { owner: first.owner });
		assert.ok(original);
		await reads.release(selection.id, { owner: first.owner });
		const file = new File([new Uint8Array(originalBytes)], 'Original.sscape');
		registerDesktopOriginalFile(file, original);
		await first.controller.actions.project.openScapeFile(file, () => assert.fail('Unexpected collision'));
		await first.controller.actions.preferences.update({ saving: { autoSaving: false, askBeforeClosing: true } });
		await first.controller.actions.project.rename('Durably saved edit');
		if (!persistent) {
			savePath = join(root, 'Unpublished.sscape');
			refuseStagedWrite = true;
			await assert.rejects(first.controller.actions.project.saveScape(), (error: unknown) =>
				/Could not write staged archive/u.test(errorDiagnosticMessage(error, '')));
			await assert.rejects(readFile(savePath), { code: 'ENOENT' });
			assert.equal(await pendingProjectFileAssociation(first.store.settingsRepository, project.id), undefined);
			assert.equal(writeCommits, 0);
			assert.equal(choices, 1);
			refuseStagedWrite = false;
			choices = 0;
			savePath = destination;
		}
		attemptedAssociations.length = 0;
		await rename(associationPath, backup);
		await mkdir(associationPath);
		obstruction = true;
		const receipt = await first.controller.actions.project.saveScape();
		assert.ok('manifest' in receipt);
		assert.equal(first.controller.getSnapshot().save.state, 'saved');
		if (persistent) assert.match(first.controller.getSnapshot().status.message, /saved.*remember/iu);
		else assert.equal(first.controller.getSnapshot().status.state, 'success');
		assert.equal(choices, 1);
		assert.equal(writeCommits, 1);
		assert.equal(attemptedAssociations.length, 2);
		assert.deepEqual(attemptedAssociations[0], attemptedAssociations[1]);
		assert.deepEqual(await readFile(originalPath), originalBytes);
		assert.equal(await savedTitle(destination), 'Durably saved edit');
		assert.equal(await first.controller.actions.project.prepareClose(), true);
		assert.equal(prompts, 0);
		if (persistent) {
			await first.controller.actions.project.rename('Continued in the saved copy');
			assert.equal(await first.controller.actions.project.saveFile(), true);
			assert.equal(first.controller.getSnapshot().save.state, 'saved');
			assert.match(first.controller.getSnapshot().status.message, /saved.*remember/iu);
			assert.equal(choices, 1, 'subsequent Save retains the new destination in memory');
			assert.equal(writeCommits, 2);
			assert.equal(await savedTitle(destination), 'Continued in the saved copy');
			assert.deepEqual(await readFile(originalPath), originalBytes);
		}
	} finally {
		await first.controller.dispose();
		await first.store.close();
		if (obstruction) await removeObstruction();
	}

	const next = await launch();
	try {
		await next.controller.actions.project.openById(project.id);
		assert.equal(next.controller.project?.title, persistent ? 'Continued in the saved copy' : 'Durably saved edit');
		savePath = nextDestination;
		await next.controller.actions.project.rename('Edited after restart');
		assert.equal(await next.controller.actions.project.saveFile(), true);
		assert.deepEqual(await readFile(originalPath), originalBytes, 'the prior association never supplies stale overwrite authority');
		if (persistent) {
			assert.equal(choices, 2);
			assert.equal(await savedTitle(destination), 'Continued in the saved copy');
			assert.equal(await savedTitle(nextDestination), 'Edited after restart');
		} else {
			assert.equal(choices, 1);
			assert.equal(await savedTitle(destination), 'Edited after restart');
		}
		assert.equal(await pendingProjectFileAssociation(next.store.settingsRepository, project.id), undefined);
	} finally {
		await next.controller.dispose();
		await next.store.close();
	}

	async function removeObstruction() {
		await rmdir(associationPath);
		await rename(backup, associationPath);
		obstruction = false;
	}
	async function savedTitle(path: string) {
		const inspection = await native.inspectScapeProject(new Blob([await readFile(path)]), null,
			{ signal: new AbortController().signal }, { retain() {} });
		assert.equal(inspection.id, project.id);
		return inspection.title;
	}
	async function launch() {
		const owner = Object.freeze({}), registry = new ProjectFileAssociations(associationPath, originals);
		const handlers = new Map<string, (event: unknown, value: unknown) => unknown>();
		const handle = (channel: string, handler: (event: unknown, value: unknown) => unknown) => { handlers.set(channel, handler); };
		registerProjectSavingIpc({ channels: IPC, ownerFor: () => owner, files: registry, handle,
			storage: {} as TemporaryProjectStorage, chooseFolder: async () => null, prompt: async () => { prompts++; return { response: 1 }; } });
		registerFileCapabilityIpc({ channels: IPC, ownerFor: () => owner, handle,
			desktopSmokeProbe: { resolveSavePath: () => null }, dialog: { async showSaveDialog() { choices++; return { canceled: false, filePath: savePath }; } },
			opaqueId: String, pendingOpenProjects: { dispatch() {} }, readCapabilities: reads, saveTargets: targets,
			saves, originalFiles: originals, windowFor: () => null });
		const invoke = async (channel: string, value?: unknown) => {
			if (channel === IPC.rememberProjectFile) attemptedAssociations.push(value);
			if (channel === IPC.writeChunk && refuseStagedWrite) throw new Error('Could not write staged archive');
			try {
				const result = await handlers.get(channel)!(null, value);
				if (channel === IPC.finishWrite) writeCommits++;
				return result;
			} catch (error) {
				if (channel === IPC.rememberProjectFile && obstruction && !persistent) await removeObstruction();
				throw error;
			}
		};
		const preload = createProjectSavingPreload({ invoke, send: () => undefined },
			{ opaqueId: String, original: value => value, boolean: Boolean });
		const operations = ['chooseSaveTarget', 'releaseSaveTarget', 'beginWrite', 'writeChunk', 'patchFinalPrefix', 'finishWrite', 'abortWrite', 'releaseOriginalFile'] as const;
		const fileService = createAudioEditorFileService({ bridge: {
			...preload, ...Object.fromEntries(operations.map(name => [name, (value: unknown) => invoke(IPC[name], value)])),
		} });
		const runtime = createSoundscaperProjectRuntimeSelection(), store = createSoundscaperProjectStore({ indexedDB, preferOpfs: false });
		const controller = createAudioEditorController(null, { headless: true, productId: 'soundscaper', copy: COPY, locale: 'en',
			store, projectRuntime: runtime, sessionController: runtime.createSessionController(), fileService, scapeProjectRuntime: native,
			engine: createMemoryEngine() as unknown as Options['engine'], ffmpeg: createMemoryFfmpeg() as unknown as Options['ffmpeg'],
		});
		await controller.ready;
		return { controller, owner, store };
	}
});
