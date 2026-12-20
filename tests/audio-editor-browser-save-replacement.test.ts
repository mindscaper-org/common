/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { createProjectFileSaving } from '../src/common/editor/controller/document/internal/project-file-saving.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { MissingBrowserProjectSaveTargetError } from '../src/common/editor/file-save-stream.ts';
import { createWorkspaceApplicationMenus } from '../src/common/editor/ui/workspace/workspace-application-menu-runtime.js';
import { encodeWav } from '../src/common/editor/wav.js';
import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { findMenuItem } from './helpers/application-menu-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const originalName = 'First.sscape';
const replacementName = 'Replacement.sscape';
const editedTitle = 'Still editable after removal';

interface MenuItem {
	readonly id?: string;
	readonly items?: readonly MenuItem[];
	readonly onClick?: () => unknown;
}

test('File Save offers a deliberate replacement for a physically missing remembered browser destination', async context => {
	const fixture = await prepareFixture(context);
	await unlink(join(fixture.directory, originalName));
	await fixture.controller.actions.project.rename(editedTitle);
	await fixture.saveFromMenu();
	assert.deepEqual(fixture.dialogs, ['save-project-destination']);
	assert.deepEqual(fixture.counts(), [1, 2, 1]);
	assert.equal(fixture.controller.project?.title, editedTitle);
	// Dismissing the existing dialog has no write side effect. A subsequent Save offers the choice again.
	await fixture.saveFromMenu();
	assert.deepEqual(fixture.dialogs, ['save-project-destination', 'save-project-destination']);
	assert.deepEqual(fixture.counts(), [1, 2, 1]);
	// The dialog's explicit Save As action uses the ordinary existing controller call.
	const replacement = await fixture.controller.actions.project.saveAs();
	assert.ok('method' in replacement && replacement.method === 'file-system-access');
	assert.deepEqual(fixture.counts(), [2, 3, 2]);
	const latestTitle = `${editedTitle} again`;
	await fixture.controller.actions.project.rename(latestTitle);
	await fixture.saveFromMenu();
	assert.deepEqual(fixture.counts(), [2, 4, 3]);
	assert.deepEqual(fixture.dialogs, ['save-project-destination', 'save-project-destination']);
	const fresh = await controllerSession(context, { scapeProjectRuntime: createSoundscaperScapeNativeRuntime() });
	const file = new File([Uint8Array.from(await readFile(join(fixture.directory, replacementName)))], replacementName);
	const reopened = await fresh.controller.actions.project.openScape(file, { recover: false });
	assert.equal(reopened?.project.title, latestTitle);
	const source = reopened?.project.sources[0];
	assert.ok(source);
	const pcm: number[] = [];
	for await (const chunk of fresh.store.readSourceChunks(source.storageKey)) pcm.push(...chunk.channels[0]!);
	assert.deepEqual(Float32Array.from(pcm), fixture.input);
});

for (const stage of ['permission', 'write', 'commit'] as const) test(`a ${stage} failure keeps its genuine File Save error`, async context => {
	const fixture = await prepareFixture(context, stage);
	await fixture.controller.actions.project.rename(editedTitle);
	const expected = {
		name: stage === 'permission' ? 'NotAllowedError' : 'NotFoundError',
		message: `The destination failed during ${stage}.`,
	};
	await assert.rejects(fixture.saveFromMenu, (error: unknown) => {
		const primary: unknown = stage === 'write' && error instanceof AggregateError ? error.errors[0] : error;
		assert.ok(primary instanceof Error);
		assert.equal(primary.name, expected.name);
		assert.equal(primary.message, expected.message);
		return true;
	});
	assert.deepEqual(fixture.counts(), [1, 2, 1]);
	assert.deepEqual(fixture.dialogs, []);
});

test('a missing retained target stops automatic saves without invalidating the explicit replacement choice', async () => {
	let project = { id: 'active', title: 'Saved' };
	const pending: VoidFunction[] = [];
	let attempts = 0;
	const missing = new MissingBrowserProjectSaveTargetError(new DOMException('The old file was removed.', 'NotFoundError'));
	const saving = createProjectFileSaving({
		desktop: false, getProject: () => project, getOpenProjectIds: () => [project.id],
		getProjects: () => [{ project, readOnly: false }], getWritableProject: () => project, isProjectWritable: () => true,
		getPreferences: () => ({ autoSaving: true, askBeforeClosing: false }),
		activate() {}, flushInternal() {}, discard() {}, prepareOriginal() {},
		async ask() { return 'cancel'; },
		async write() { attempts += 1; throw missing; },
		handleError: error => assert.fail(`unexpected background error: ${String(error)}`),
		schedule(callback) { return pending.push(callback); },
	});
	try {
		await saving.opened(project, { fileHandle: {} });
		for (const title of ['First edit', 'Second edit']) {
			project = { ...project, title };
			saving.observe();
			const trigger = pending.shift();
			assert.ok(trigger);
			trigger();
			await saving.drain();
		}
		assert.equal(attempts, 1);
		await assert.rejects(() => saving.save(), error => error === missing);
		assert.equal(attempts, 1);
	} finally { await saving.dispose(); }
});

async function prepareFixture(context: TestContext, failure?: 'permission' | 'write' | 'commit') {
	const directory = await mkdtemp(join(tmpdir(), 'soundscaper-gone-save-target-'));
	context.after(async () => { await rm(directory, { recursive: true, force: true }); });
	let pickCount = 0;
	let closeCount = 0;
	let openCount = 0;
	const error = (stage: string) => new DOMException(`The destination failed during ${stage}.`,
		stage === 'permission' ? 'NotAllowedError' : 'NotFoundError');
	const fileService = createAudioEditorFileService({ scope: { async showSaveFilePicker() {
		const name = [originalName, replacementName][pickCount++];
		assert.ok(name, 'each replacement requires the explicit picker');
		const path = join(directory, name);
		await (await open(path, 'wx')).close();
		return {
			name,
			async createWritable() {
				openCount += 1;
				const failing = openCount > 1 ? failure : undefined;
				if (failing === 'permission') throw error(failing);
				try { await stat(path); } catch (reason) {
					if (reason && typeof reason === 'object' && 'code' in reason && reason.code === 'ENOENT') {
						throw new DOMException('The selected file no longer exists.', 'NotFoundError');
					}
					throw reason;
				}
				const handle = await open(path, 'w');
				return {
					async write(bytes: Uint8Array) { if (failing === 'write') throw error(failing); await handle.write(bytes); },
					async close() { if (failing === 'commit') throw error(failing); await handle.close(); closeCount += 1; },
					async abort() { await handle.close(); },
				};
			},
		};
	} } });
	const { controller } = await controllerSession(context, { fileService, scapeProjectRuntime: createSoundscaperScapeNativeRuntime() });
	const input = new Float32Array(2_400).fill(.25);
	await controller.actions.project.importFiles([new File([Uint8Array.from(encodeWav([input], { float: true, sampleRate: 48_000 }))],
		'Voice.wav', { type: 'audio/wav' })], { destination: 'timeline' });
	const first = await controller.actions.project.saveAs();
	assert.ok('method' in first && first.method === 'file-system-access');
	const dialogs: string[] = [];
	async function saveFromMenu() {
		const snapshot = controller.getSnapshot();
		const input = {
			productId: 'soundscaper', aboutLabel: 'About', capabilities: {}, locale: 'en', copy: ENGLISH_COPY, project: snapshot.project,
			snapshot, controller, blocked: false, editBlocked: false, handoffBlocked: false, showArmControls: false,
			selectionActive: false, selectedClip: null, durationFrames: 0, projectBinEffectivelyOpen: false, uiFlags: {},
			fileService, parityRuntime: { actions: null }, run: (operation: () => unknown) => operation(),
			setDialog: (dialog: string) => { dialogs.push(dialog); },
		};
		const menus = createWorkspaceApplicationMenus(new Proxy(input, {
			get: (target, property, receiver) => Reflect.has(target, property) ? Reflect.get(target, property, receiver) : () => undefined,
		}) as unknown as Parameters<typeof createWorkspaceApplicationMenus>[0]) as readonly MenuItem[];
		const item = findMenuItem(menus, 'save-project');
		assert.ok(item?.onClick);
		await item.onClick();
	}
	return { controller, directory, dialogs, input, saveFromMenu, counts: () => [pickCount, openCount, closeCount] };
}
