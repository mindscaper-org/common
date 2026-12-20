/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { importWorkspaceRoutedFiles } from '../src/common/editor/ui/workspace/import-workspace-routed-files.ts';
import { libsndfileRifxSamples } from './helpers/libsndfile-rifx-fixture.ts';
import { storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createReviewedAudioCodecRuntime } from './helpers/reviewed-audio-codec-runtime.ts';

for (const [format, upperSample, lowerSample] of [
	['s16', 24575 / 32768, -32767 / 32768],
	['s24', 6291455 / 8388608, -8388607 / 8388608],
	['f32', .75, -1], ['f64', .75, -1],
] as const) {
	test(`File Open and Import preserve exact ${format} RIFX samples from an extensionless selection`, async context => {
		const { controller, store } = await controllerSession(context, { ffmpeg: createReviewedAudioCodecRuntime() });
		const file = new File([libsndfileRifxSamples(format)], 'Field take', { type: 'application/octet-stream' });
		const expected = new Float32Array([.25, -.5, upperSample, lowerSample]);
		const unexpected = () => assert.fail('RIFX WAVE must use the existing audio import route');

		await importWorkspaceRoutedFiles({
			controller, files: [file], importOptions: { destination: 'timeline' },
			projectBinVisible: false, openProjectFile: unexpected, requestCueImport: unexpected,
		});
		const original = clipboardProject(controller.project);
		await assertPcm(original);
		await controller.actions.project.flush();

		await openWorkspaceProjectFile(controller, file, unexpected);
		const opened = clipboardProject(controller.project);
		assert.notEqual(opened.id, original.id);
		assert.equal(opened.title, file.name);
		await assertPcm(opened);
		await controller.actions.project.openById(original.id);
		assert.deepEqual(clipboardProject(controller.project).clips, original.clips);

		async function assertPcm(project: ReturnType<typeof clipboardProject>): Promise<void> {
			assert.equal(project.clips.length, 1);
			const [clip] = project.clips;
			assert.ok(clip?.kind === 'audio');
			assert.equal(clip.timelineStartFrame, 0);
			assert.equal(clip.durationFrames, expected.length);
			const source = project.sources.find(candidate => candidate.id === clip.sourceId);
			assert.ok(source?.kind === 'audio');
			assert.deepEqual([source.sampleRate, source.channelCount, source.frameCount], [48_000, 1, expected.length]);
			assert.deepEqual(await storedChannel(store, clip.sourceId, 0), expected);
		}
	});
}

test('File Open leaves the current project in place when an extensionless RIFX is not WAVE', async context => {
	const { controller, store } = await controllerSession(context);
	const file = new File(['RIFX\0\0\0\x04Egg!'], 'Different RIFX form');
	await controller.actions.project.flush();
	const before = await store.listProjects();
	const projectId = controller.project?.id;

	await assert.rejects(openWorkspaceProjectFile(controller, file, () => assert.fail('unexpected Scape open')),
		/Choose a supported project or import file/u);
	assert.equal(controller.project?.id, projectId);
	assert.deepEqual(await store.listProjects(), before);
});
