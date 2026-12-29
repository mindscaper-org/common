/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { storedChannel } from './helpers/audio-editor-multitrack-selection-harness.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { extendedWaveImportFixture } from './helpers/audio-format-import-cases.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const pcm = createFixtureSamples(4800, (index) => index % 4 < 2 ? .25 : -.125);
const wav = Uint8Array.from(encodeWav([pcm], { sampleRate: 48_000, float: true, dither: false }));

for (const signature of ['RIFF', 'RF64', 'BW64'] as const) {
	test(`File Open admits explicitly selected extensionless ${signature} WAVE that File Import already decodes`, async context => {
		const { controller, store } = await controllerSession(context);
		const extended = signature === 'RIFF' ? null : extendedWaveImportFixture(signature);
		const file = new File([extended ? Uint8Array.from(extended.buffer) : wav], 'Recorder take',
			{ type: 'application/octet-stream' });
		const expectedPcm = extended?.expectedPcm ?? [pcm];
		await controller.actions.project.importFiles([file], { destination: 'timeline' });
		const before = clipboardProject(controller.project);
		await assertImportedPcm(before);
		await controller.actions.project.flush();

		await openWorkspaceProjectFile(controller, file, () => assert.fail('WAVE must enter the normal audio import route'));
		const opened = clipboardProject(controller.project);
		assert.notEqual(opened.id, before.id);
		assert.equal(opened.title, file.name);
		await assertImportedPcm(opened);
		await controller.actions.project.openById(before.id);
		assert.deepEqual(clipboardProject(controller.project).clips, before.clips);

		async function assertImportedPcm(project: ReturnType<typeof clipboardProject>): Promise<void> {
			assert.equal(project.clips.length, 1);
			const clip = project.clips[0];
			assert.ok(clip?.kind === 'audio');
			assert.equal(clip.timelineStartFrame, 0);
			assert.equal(clip.durationFrames, pcm.length);
			for (const [channel, expected] of expectedPcm.entries()) {
				assert.deepEqual(await storedChannel(store, clip.sourceId, channel), expected);
			}
		}
	});
}

test('a project switch retires File Open while the selected WAVE header is being read', async context => {
	const { controller, store } = await controllerSession(context);
	const file = new File([wav], 'Pending recorder take');
	const started = deferred<void>();
	const release = deferred<void>();
	const slice = file.slice.bind(file);
	context.mock.method(file, 'slice', (start: number, end: number) => {
		assert.deepEqual([start, end], [0, 12]);
		const part = slice(start, end);
		const read = part.arrayBuffer.bind(part);
		context.mock.method(part, 'arrayBuffer', async () => {
			started.resolve();
			await release.promise;
			return read();
		});
		return part;
	});
	const opening = openWorkspaceProjectFile(controller, file, () => assert.fail('unexpected Scape open'));
	const retired = assert.rejects(opening, { name: 'AbortError' });
	try {
		await Promise.race([started.promise, retired.then(() => assert.fail('File Open did not read the selected header'))]);
		const current = await controller.actions.project.create({ title: 'Current project' });
		await controller.actions.project.flush();
		const before = await store.listProjects();
		release.resolve();
		await retired;
		assert.equal(controller.project?.id, current);
		assert.deepEqual(await store.listProjects(), before);
	} finally { release.resolve(); }
});
