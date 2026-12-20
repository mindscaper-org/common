/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isOfflineInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { isDispositionReport } from '../src/common/editor/delivery-report.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { sesxDesktopHardwareFixture } from './helpers/sesx-desktop-hardware-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const session = `<sesx><session sampleRate="48000" audioChannelType="mono"><tracks><audioTrack>
<audioClip fileID="0" name="First" startPoint="480" endPoint="484" sourceInPoint="2" sourceOutPoint="6"/>
<audioClip fileID="0" name="Second" startPoint="720" endPoint="724" sourceInPoint="6" sourceOutPoint="10"/>
<audioClip fileID="0" name="Offline" startPoint="960" endPoint="964" sourceInPoint="20" sourceOutPoint="24" offline="true"/>
</audioTrack></tracks></session><files><file id="0" relativePath="Stereo.wav"/></files></sesx>`;

function wave(frames: number, value: number) {
	return Uint8Array.from(encodeWav([new Float32Array(frames).fill(value)], { sampleRate: 48_000, float: true }));
}

for (const { name, adjacent, authorized, expected, stages, prompts, fallback } of [
	{ name: 'retries a short adjacent source with the complete authorized copy', adjacent: 8, authorized: 12, expected: 12, stages: 2, prompts: 1, fallback: true },
	{ name: 'keeps the better adjacent source when the selected copy is even shorter', adjacent: 8, authorized: 7, expected: 8, stages: 1, prompts: 1, fallback: false },
	{ name: 'keeps the short adjacent source when the folder choice is cancelled', adjacent: 8, authorized: null, expected: 8, stages: 1, prompts: 1, fallback: false },
	{ name: 'keeps an adjacent source ending at the last playable trim without prompting', adjacent: 10, authorized: null, expected: 10, stages: 1, prompts: 0, fallback: false },
] as const) test(`desktop SESX File Open ${name}`, async context => {
	const hardware = await sesxDesktopHardwareFixture(session, wave(adjacent, .25), {
		extraFiles: authorized === null ? [] : [{ path: 'Selected/Stereo.wav', bytes: wave(authorized, -.5) }],
		selectedMediaFolder: authorized === null ? null : 'Selected',
	});
	context.after(hardware.close);
	const { controller, store } = await controllerSession(context, {
		fileService: hardware.fileService, adaptAudacityProject: importSoundscaperAudacityProject,
	});
	const beginWrite = store.beginSourceWrite.bind(store);
	const staged: string[] = [];
	context.mock.method(store, 'beginSourceWrite', (...args: Parameters<typeof beginWrite>) => {
		staged.push(args[0]);
		return beginWrite(...args);
	});
	const choices = await hardware.fileService.chooseFiles({ purpose: 'project', multiple: false });
	assert.equal(choices.length, 1);
	await hardware.fileService.withReadDescriptors(choices, {}, async (files: readonly File[]) => {
		const file = files[0];
		assert.ok(file);
		await openWorkspaceProjectFile(controller, file, () => assert.fail('Unexpected Scape open'));
	});
	assert.equal(hardware.mediaFolderPrompts(), prompts);
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	const source = project.sources.find(candidate => candidate.id === project.clips[0]?.sourceId);
	assert.ok(source && source.kind === 'audio');
	assert.equal(source.frameCount, expected);
	assert.deepEqual((await store.readSourceChunk(source.storageKey, 0))?.channels[0],
		new Float32Array(expected).fill(fallback ? -.5 : .25));
	assert.deepEqual(project.clips.map(({ timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames }) => (
		[timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames]
	)), expected < 10 ? [[480, 4, 2, 4], [720, 2, 6, 2], [722, 2, 8, 2], [960, 4, 20, 4]]
		: [[480, 4, 2, 4], [720, 4, 6, 4], [960, 4, 20, 4]]);
	const offline = project.sources.find(isOfflineInterchangeAudioSource);
	assert.ok(offline);
	assert.equal(offline.frameCount, 24);
	assert.equal(await store.getSourceMetadata(offline.storageKey), null);
	if (expected < 10) assert.equal(project.clips[2]?.sourceId, offline.id);
	assert.equal(staged.length, stages);
	assert.equal(source.storageKey, staged.at(-1));
	for (const id of staged.slice(0, -1)) assert.equal(await store.getSourceMetadata(id), null);
	const report = controller.getSnapshot().deliveryReport;
	assert.ok(isDispositionReport(report));
	assert.equal(report.items.some(item => 'code' in item && item.code === 'sesx.clip-tail-retained-offline'), expected < 10);
	assert.deepEqual(hardware.releasedSessions.length, 1);
	assert.equal(hardware.releasedReads.length, authorized === null ? 2 : 3);
});
