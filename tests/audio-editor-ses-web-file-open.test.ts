/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { isOfflineInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { formatFileFailure } from '../src/common/editor/format-file-failure.ts';
import { parseSesDocument } from '../src/common/editor/ses-import.ts';
import { parseSesxDocument, sesxAudioReferences } from '../src/common/editor/sesx-import.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createSesFixture } from './helpers/ses-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

// The explicitly offline cut from the existing desktop SESX reopen control.
const OFFLINE_SESX = `<sesx><session sampleRate="48000" audioChannelType="stereo"><tracks>
<audioTrack><trackParameters><name>Voice</name></trackParameters>
<audioClip fileID="0" name="Offline" startPoint="4800" endPoint="6000" sourceInPoint="12000" sourceOutPoint="13200" offline="true"/>
</audioTrack></tracks></session><files><file id="0" relativePath="Voice.wav"/></files></sesx>`;

async function openThroughFileMenuRoute(context: TestContext, file: File) {
	const { controller, store } = await controllerSession(context, { adaptAudacityProject: importSoundscaperAudacityProject });
	const wave = Uint8Array.from(encodeWav([new Float32Array(2_400).fill(.25)], { sampleRate: 48_000, float: true }));
	await controller.actions.project.importFiles([new File([wave], 'Previous.wav', { type: 'audio/wav' })], { destination: 'timeline' });
	await controller.actions.project.flush();
	const previous = controller.project;
	assert.ok(previous);
	assert.equal(previous.clips.length, 1);
	try {
		await openWorkspaceProjectFile(controller, file, () => assert.fail('Audition sessions must use their own project opener'));
	} catch (error) {
		assert.equal(controller.project?.id, previous.id);
		assert.deepEqual(controller.project?.clips, previous.clips);
		assert.deepEqual(await store.loadProject(previous.id), previous);
		throw error;
	}
	await controller.actions.project.flush();
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	assert.notEqual(project.id, previous.id);
	assert.deepEqual(await store.loadProject(previous.id), previous);
	assert.deepEqual(await store.loadProject(project.id), project);
	return { project, store };
}

test('web File Open retains an authored SESX offline cut without needing a media file', async context => {
	const document = parseSesxDocument(OFFLINE_SESX);
	assert.deepEqual(sesxAudioReferences(document), []);
	assert.equal(document.tracks[0]?.clips[0]?.offline, true);
	const { project, store } = await openThroughFileMenuRoute(context, new File([OFFLINE_SESX], 'Offline.sesx', { type: 'application/xml' }));
	assert.equal(project.title, 'Offline');
	const [cut] = project.clips;
	assert.ok(cut);
	assert.deepEqual([cut.timelineStartFrame, cut.durationFrames, cut.sourceStartFrame, cut.sourceDurationFrames], [4800, 1200, 12_000, 1200]);
	const source = project.sources.find(value => value.id === cut.sourceId);
	assert.ok(source && isOfflineInterchangeAudioSource(source));
	assert.deepEqual(source.opaqueExtensions['soundscaper.interchange'], {
		format: 'sesx', mediaId: '0', path: 'Voice.wav', offline: true, channelMapStatus: 'implicit',
	});
	assert.equal(await store.getSourceMetadata(source.storageKey), null);
});

test('web File Open retains tracks from a legacy SES with no external media', async context => {
	const bytes = Uint8Array.from(createSesFixture({ tracks: [{ name: 'Isolated Session', gain: .5 }], files: [], clips: [] }));
	assert.deepEqual(sesxAudioReferences(parseSesDocument(bytes).document), []);
	const { project } = await openThroughFileMenuRoute(context, new File([bytes], 'Legacy.ses', { type: 'application/octet-stream' }));
	assert.equal(project.title, 'Legacy');
	assert.deepEqual(project.tracks.map(({ name, gain }) => [name, gain]), [['Isolated Session', .5]]);
	assert.deepEqual(project.clips, []);
	assert.deepEqual(project.sources, []);
});

test('web File Open reports actual referenced audio before replacing an existing project', async context => {
	const xml = OFFLINE_SESX.replace(' offline="true"', '');
	assert.equal(sesxAudioReferences(parseSesxDocument(xml))[0]?.name, 'Voice.wav');
	await assert.rejects(() => openThroughFileMenuRoute(context, new File([xml], 'Referenced.sesx', { type: 'application/xml' })), error => {
		assert.equal(formatFileFailure(error)?.reason, 'EXTERNAL_MEDIA_REQUIRED');
		assert.equal(formatFileFailure(error)?.message.key, 'ui.formatFileFailure.sesxExternalMediaRequired');
		return true;
	});
});


test('switching projects during web SESX File Open retires the pending session', async context => {
	const { controller } = await controllerSession(context, { adaptAudacityProject: importSoundscaperAudacityProject });
	const file = new File([OFFLINE_SESX], 'Offline.sesx', { type: 'application/xml' });
	const entered = deferred<void>();
	const resume = deferred<void>();
	const readText = file.text.bind(file);
	context.mock.method(file, 'text', async () => {
		entered.resolve();
		await resume.promise;
		return readText();
	});
	const opening = openWorkspaceProjectFile(controller, file, () => assert.fail('Unexpected Scape import'));
	const retired = assert.rejects(opening, { name: 'AbortError' });
	let activeId: string;
	try {
		await entered.promise;
		activeId = await controller.actions.project.create({ title: 'Different project' });
	} finally { resume.resolve(); }
	await retired;
	assert.equal(controller.project?.id, activeId);
	assert.equal(controller.project?.title, 'Different project');
	assert.deepEqual(controller.project?.clips, []);
});
