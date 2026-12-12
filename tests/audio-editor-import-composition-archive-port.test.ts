/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createImportComposition } from '../src/common/editor/controller/import/import-composition.ts';
import type { ImportCompositionDependencies } from '../src/common/editor/controller/import/internal/import-composition-types.ts';
import type { ProjectBinClip, ProjectBinSource } from '../src/common/editor/controller/import/project-bin-types.ts';
import { EditorControllerLifetime } from '../src/common/editor/controller/shared/lifecycle.ts';
import { registerDesktopOriginalFile } from '../src/common/editor/desktop-original-file-port.ts';
import { desktopOriginalForProject, resetDesktopOriginal } from '../src/common/editor/desktop-overwrite-original.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { commandOfType, createFixture, file } from './audio-editor-project-import-service-fixture.ts';
import { deferred, remainsPending } from './helpers/async-test-control.ts';
import { clipFixture, projectFixture } from './helpers/project-bin-service-harness.ts';

test('legacy project import uses the injected archive runtime and adapts its project', async () => {
	const fixture = createFixture();
	const invoked: string[] = [];
	const decoded = {
		project: { id: 'imported', title: 'Decoded', sources: [], tracks: [], clips: [] },
		sources: [], warnings: [],
	};
	const dependencies = compositionDependencies(fixture, {
		decodeLegacyAupProject: async () => { invoked.push('decode'); return decoded; },
		convertLegacyAupToProject: async () => { invoked.push('convert'); return decoded; },
	});

	const imported = await createImportComposition(dependencies).importFile(file('session.aup'));
	assert.deepEqual(invoked, ['decode', 'convert']);
	assert.equal(imported.project.title, 'Adapted');
	assert.equal(fixture.calls.includes('create-project'), true);
});

test('a Project Bin replacement rejects a legacy project without loading its archive', async () => {
	const fixture = createFixture();
	const project = projectFixture({ id: 'current', projectBinClips: [clipFixture({ id: 'bin', binItemId: 'target' })] });
	const invoked: string[] = [];
	const dependencies = compositionDependencies(fixture, {
		decodeLegacyAupProject: async () => {
			invoked.push('decode');
			return { project: { id: 'another-project', sources: [], tracks: [], clips: [] }, sources: [], warnings: [] };
		},
		convertLegacyAupToProject: async () => { throw new Error('Unexpected archive conversion.'); },
	});
	const composition = createImportComposition({
		...dependencies,
		getProject: () => project as ReturnType<ImportCompositionDependencies['getProject']>,
		captureActiveDocument: () => ({ project, history: {} }) as ReturnType<ImportCompositionDependencies['captureActiveDocument']>,
		restoreActiveDocument() {},
		replacementSaves: { suspendProject() {}, resumeProject() {}, drain: async () => undefined },
	});
	await assert.rejects(composition.projectBin.prepareProjectBinReplacement('bin', file('another.aup')));
	assert.deepEqual(invoked, []);
	assert.equal(fixture.calls.includes('create-project'), false);
	assert.equal(dependencies.state.importing, false);
});

for (const outcome of ['cancel', 'cancel-with-held-receipt', 'apply']) test(`original overwrite follows replacement settlement, ${outcome}`, async () => {
	const fixture = createFixture();
	const dependencies = compositionDependencies(fixture, {
		decodeLegacyAupProject: async () => { throw new Error('Unexpected archive decode.'); },
		convertLegacyAupToProject: async () => { throw new Error('Unexpected archive conversion.'); },
	});
	let project = projectFixture({ id: 'current' });
	let history = { present: project };
	const composition = createImportComposition({
		...dependencies,
		getProject: () => project as ReturnType<ImportCompositionDependencies['getProject']>,
		captureActiveDocument: () => ({ project, history }) as ReturnType<ImportCompositionDependencies['captureActiveDocument']>,
		restoreActiveDocument: (snapshot) => {
			history = snapshot.history as typeof history;
			project = history.present;
		},
		replacementSaves: { suspendProject() {}, resumeProject() {}, drain: async () => undefined },
		commit: (command) => {
			const source = commandOfType(command, 'source/add')?.source as ProjectBinSource;
			const added = commandOfType(command, 'project-bin/add')?.clip as ProjectBinClip | undefined;
			const current = project.projectBin?.clips ?? [];
			const clips = added ? [...current, { ...added, binItemId: added.id }]
				: current.map(clip => ({ ...clip, sourceId: source.id }));
			project = {
				...project, sources: [...project.sources, source],
				projectBin: { clips },
			};
			history = { present: project };
			return undefined;
		},
	});
	const pcm = new Uint8Array(encodeWav([new Float32Array(24)], { sampleRate: 48_000, bitDepth: 16 })).buffer;
	const originalId = 'c'.repeat(48), candidateId = 'd'.repeat(48);
	const original = new File([pcm], 'selected-original.wav', { type: 'audio/wav' });
	const candidate = new File([pcm], 'replacement.wav', { type: 'audio/wav' });
	const releases: string[] = [];
	const releaseEntered = deferred<void>(), releaseSettled = deferred<void>();
	const held = outcome === 'cancel-with-held-receipt';
	registerDesktopOriginalFile(original, { id: originalId, name: original.name }, (id) => { releases.push(id); });
	registerDesktopOriginalFile(candidate, { id: candidateId, name: candidate.name }, (id) => {
		releases.push(id);
		releaseEntered.resolve();
		return held ? releaseSettled.promise : undefined;
	});
	try {
		const imported = await composition.importFile(original, { destination: 'project-bin' });
		assert.equal(desktopOriginalForProject(dependencies.state, project.id)?.id, originalId);
		const base = project;
		const preparing = composition.projectBin.prepareProjectBinReplacement(imported.clipId, candidate);
		if (held) {
			const cancelled = assert.rejects(preparing, { name: 'AbortError' });
			await releaseEntered.promise;
			assert.equal(project.sources.length, 2);
			const teardown = composition.projectBin.dispose();
			releaseSettled.resolve();
			await Promise.all([cancelled, teardown]);
		} else {
			const stage = await preparing;
			assert.ok(stage);
			assert.equal(desktopOriginalForProject(dependencies.state, project.id)?.id, originalId);
			if (outcome === 'apply') assert.equal(composition.projectBin.applyProjectBinReplacement(stage.token), imported.clipId);
			else assert.equal(await composition.projectBin.cancelProjectBinReplacement(stage.token), true);
		}
		assert.equal(dependencies.state.importing, false);
		if (outcome === 'apply') {
			assert.equal(project.projectBin?.clips[0]?.sourceId, project.sources[1]?.id);
			assert.equal(fixture.deletedSources.length, 0);
			assert.equal(desktopOriginalForProject(dependencies.state, project.id), null);
			assert.deepEqual(releases, [candidateId, originalId]);
		} else {
			assert.equal(project, base);
			assert.equal(fixture.deletedSources.length, 1);
			assert.equal(desktopOriginalForProject(dependencies.state, project.id)?.id, originalId);
			assert.deepEqual(releases, [candidateId]);
		}
	} finally {
		releaseSettled.resolve();
		resetDesktopOriginal(dependencies.state);
	}
});

test('disposing Project Bin aborts a replacement held at original admission', async () => {
	const fixture = createFixture();
	const entered = deferred<void>(), held = deferred<void>();
	const project = projectFixture({ id: 'current', projectBinClips: [clipFixture({ id: 'bin', binItemId: 'target' })] });
	const dependencies = compositionDependencies(fixture, {
		decodeLegacyAupProject: async () => { throw new Error('Unexpected archive decode.'); },
		convertLegacyAupToProject: async () => { throw new Error('Unexpected archive conversion.'); },
	});
	const composition = createImportComposition({
		...dependencies,
		getProject: () => project as ReturnType<ImportCompositionDependencies['getProject']>,
		captureActiveDocument: () => ({ project, history: {} }) as ReturnType<ImportCompositionDependencies['captureActiveDocument']>,
		replacementSaves: { suspendProject() {}, resumeProject() {}, drain: async () => undefined },
		captureExternalMediaFile: () => { entered.resolve(); return held.promise; },
	});
	const preparing = composition.projectBin.prepareProjectBinReplacement('bin', file('candidate.mp4', 'video/mp4'));
	const outcome = preparing.catch((error: unknown) => error);
	await entered.promise;
	const disposal = composition.projectBin.dispose();
	try {
		assert.equal(await remainsPending(disposal), false);
		assert.ok((await outcome) instanceof DOMException);
		assert.deepEqual(fixture.commands, []);
	} finally {
		held.resolve();
		await Promise.allSettled([outcome, disposal]);
	}
});

function compositionDependencies(
	fixture: ReturnType<typeof createFixture>,
	archiveRuntime: Readonly<{
		decodeLegacyAupProject: () => Promise<unknown>;
		convertLegacyAupToProject: () => Promise<unknown>;
	}>,
): ImportCompositionDependencies {
	return {
		...fixture.runtime,
		archiveRuntime,
		adaptAudacityProject: (project: Record<string, unknown>) => ({ ...project, title: 'Adapted' }),
		state: {
			...fixture.runtime.state,
			selectedTrackId: null, selectedClipId: null,
			missingSourceIds: new Set<string>(), projectBinPreview: null,
		},
		lifetime: new EditorControllerLifetime(),
		projectGeneration: {
			capture: fixture.runtime.captureProject,
			assertCurrent: fixture.runtime.assertProject,
		},
		engine: { ...fixture.runtime.engine, getPositionFrames: () => 0 },
		sourceChunkFrames: fixture.runtime.SOURCE_CHUNK_FRAMES,
		sourceChunkProviders: fixture.sourceChunkProviders,
		protectedSourceIds: new Set<string>(),
		trackColors: [],
		projectVisual: {
			activateVideoSource: () => undefined,
			revokeVideoVisual: () => undefined,
			getProjectBinClipVisualData: () => null,
		},
		createPreviewEngine: () => ({}),
		retireTimelinePlayback: async () => undefined,
		projectChanged: () => undefined,
		updateSelection: () => undefined,
		invalidateSourceRuntime: () => undefined,
		createId: () => 'test-id',
	} as unknown as ImportCompositionDependencies;
}
