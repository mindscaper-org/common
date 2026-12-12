/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createImportComposition } from '../src/common/editor/controller/import/import-composition.ts';
import type { ImportCompositionDependencies } from '../src/common/editor/controller/import/internal/import-composition-types.ts';
import { EditorControllerLifetime } from '../src/common/editor/controller/shared/lifecycle.ts';
import { createFixture, file } from './audio-editor-project-import-service-fixture.ts';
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

test('disposing Project Bin aborts a replacement held at original admission', async () => {
	const fixture = createFixture();
	const entered = deferred<void>(), held = deferred<null>();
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
		held.resolve(null);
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
		updateSelection: () => undefined,
		invalidateSourceRuntime: () => undefined,
		createId: () => 'test-id',
	} as unknown as ImportCompositionDependencies;
}
