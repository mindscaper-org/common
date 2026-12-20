/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSoundscaperProjectRuntimeSelection } from '../src/soundscaper/editor-project-runtime-selection.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { importWorkspaceRoutedFiles } from '../src/common/editor/ui/workspace/import-workspace-routed-files.ts';
import { partitionWorkspaceFiles } from '../src/common/editor/ui/workspace/workspace-file-routing.js';
import { legacyAupBatchMember } from './helpers/legacy-aup-batch-files.ts';
import { legacyAupFiles } from './helpers/more200-legacy-aup-file.ts';
import { COPY, createAudioEditorController, createMemoryEngine, createProjectStore } from './helpers/audio-editor-controller-harness.js';
import { createMemoryFfmpeg } from './helpers/audio-editor-controller-fixtures.js';

type Options = NonNullable<Parameters<typeof createAudioEditorController>[1]>;

for (const variant of ['flat', 'separate directories', 'ambiguous', 'shared', 'aliased', 'missing', 'short', 'loose', 'late read failure'] as const) {
	test(`the workspace attributes a complete legacy project batch only with exclusive companion files (${variant})`, async context => {
		const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: context.name });
		const runtime = createSoundscaperProjectRuntimeSelection();
		const controller = createAudioEditorController(null, { headless: true, locale: 'en', copy: COPY, store,
			adaptAudacityProject: importSoundscaperAudacityProject, projectRuntime: runtime, sessionController: runtime.createSessionController(),
			engine: createMemoryEngine() as unknown as Options['engine'], ffmpeg: createMemoryFfmpeg() as unknown as Options['ffmpeg'] });
		context.after(async () => { await controller.dispose(); await store.close(); });
		await controller.ready;
		const first = legacyAupBatchMember('Alpha', 'e0001.au', [.125, -.25, .375, -.5]);
		const second = legacyAupBatchMember('Beta', ['separate directories', 'ambiguous'].includes(variant) ? 'e0001.au' : 'e0002.au',
			variant === 'short' ? [.5, -.375] : [.5, -.375, .25, -.125]);
		if (variant === 'late read failure') Object.defineProperty(second.block, 'arrayBuffer', { value: () => Promise.reject(new Error('Audio file disconnected')) });
		if (variant === 'separate directories') for (const { title, project, block } of [first, second]) {
			Object.defineProperty(project, 'webkitRelativePath', { value: `Selected/${title}/${project.name}` });
			Object.defineProperty(block, 'webkitRelativePath', { value: `Selected/${title}/${title}_data/e00/d00/${block.name}` });
		}
		let secondProject = second.project;
		if (variant === 'aliased') secondProject = new File([(await second.project.text()).replace(
			'<simpleblockfile filename="e0002.au" len="4"/>', '<pcmaliasblockfile aliasfile="e0002.au" aliasstart="0" aliaslen="4" aliaschannel="0"/>',
		)], second.project.name);
		if (variant === 'shared') secondProject = new File([(await second.project.text()).replace('e0002.au', 'e0001.au')], second.project.name);
		const selected = [first.project, secondProject, first.block];
		if (variant !== 'missing') selected.unshift(second.block);
		if (variant === 'loose') selected.push(new File(['loose audio'], 'extra.wav'));
		const before = controller.project;
		const inventory = await store.listProjects();
		const importBatch = () => importWorkspaceRoutedFiles({ controller, files: selected,
			importOptions: { destination: 'timeline', trackIndex: 0, timelineStartFrame: 555 },
			openProjectFile: () => assert.fail('Expected the workspace media route'),
			projectBinVisible: false, requestCueImport: () => assert.fail('There is no CUE sheet'),
		});
		if (variant === 'late read failure') {
			assert.equal(await importBatch(), 2);
			assert.equal(controller.project?.title, first.title);
			assert.match(controller.getSnapshot().status.message, /Beta\.aup: .*damaged or inconsistent audio blocks/iu);
			assert.equal(controller.getSnapshot().projectTabs.length, 2);
			assert.equal((await store.listSources()).length, 1);
			return;
		}
		if (variant !== 'flat' && variant !== 'separate directories') {
			await assert.rejects(importBatch, /one legacy Audacity project/iu);
			assert.equal(controller.project, before);
			assert.deepEqual(await store.listProjects(), inventory);
			assert.deepEqual(await store.listSources(), []);
			return;
		}
		assert.equal(await importBatch(), selected.length);
		assert.equal(controller.project?.title, second.title);
		const tabs = controller.getSnapshot().projectTabs;
		assert.equal(tabs.length, 3);
		assert.ok(tabs.some(tab => tab.id === before?.id));
		const entries = await store.listProjects();
		for (const { title, samples } of [first, second]) {
			const entry = entries.find(project => project.title === title);
			assert.ok(entry);
			assert.ok(tabs.some(tab => tab.id === entry.id));
			assert.equal((await store.loadProject(entry.id))?.id, entry.id);
			await controller.actions.project.openById(entry.id);
			const project: typeof before = controller.project;
			assert.equal(project?.tracks[0]?.name, `${title} voice`);
			assert.equal(project?.clips[0]?.timelineStartFrame, 6000);
			assert.equal(project?.clips[0]?.durationFrames, 4);
			const source: { readonly storageKey?: unknown } | undefined = project?.sources[0];
			assert.ok(typeof source?.storageKey === 'string');
			const chunk = await store.readSourceChunk(source.storageKey, 0);
			assert.ok(chunk?.channels[0]);
			assert.deepEqual([...chunk.channels[0]], samples);
		}
		assert.equal((await store.listSources()).length, 2);
	});
}

for (const reverse of [false, true]) test(`a dropped legacy project batch reports ambiguity before publication, reverse=${String(reverse)}`, async context => {
	const store = createProjectStore({ indexedDB: null, preferOpfs: false, databaseName: context.name });
	const runtime = createSoundscaperProjectRuntimeSelection();
	const controller = createAudioEditorController(null, { headless: true, locale: 'en', copy: COPY, store,
		adaptAudacityProject: importSoundscaperAudacityProject, projectRuntime: runtime, sessionController: runtime.createSessionController(),
		engine: createMemoryEngine() as unknown as Options['engine'], ffmpeg: createMemoryFfmpeg() as unknown as Options['ffmpeg'] });
	context.after(async () => { await controller.dispose(); }); await controller.ready;
	const before = controller.project; const inventory = await store.listProjects();
	const { projectFile, dataFile } = legacyAupFiles('utf-8');
	const second = new File([await projectFile.arrayBuffer()], 'Another-project.aup', { type: projectFile.type });
	const selected = reverse ? [second, projectFile, dataFile] : [projectFile, second, dataFile];
	const routed = partitionWorkspaceFiles(selected); assert.equal(routed.projects.length, 0); assert.equal(routed.media.length, 3);
	await assert.rejects(controller.actions.project.importFiles(routed.media), /one legacy Audacity project/iu);
	assert.equal(controller.project, before); assert.deepEqual(await store.listProjects(), inventory);
	assert.deepEqual(await store.listSources(), []); assert.equal(controller.getSnapshot().importing, false);
	await controller.actions.project.importFiles([projectFile, dataFile]);
	assert.notEqual(controller.project?.id, before?.id); assert.equal(controller.project?.clips.length, 1);
	const source = controller.project?.sources[0]; assert.ok(source);
	const chunk = await store.readSourceChunk(String(source.storageKey), 0); assert.ok(chunk);
	assert.equal(chunk.frames, 4800); assert.equal(chunk.channels[0]?.[0], .25);
});
