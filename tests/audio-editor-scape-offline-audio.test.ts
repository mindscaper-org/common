/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isOfflineInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { editorProjectStorageProfileNames } from '../src/common/editor/storage/project-storage-profile.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { PcmStorageCorruptionError } from '../src/common/editor/wavpack/pcm.js';
import { request, transact } from '../src/common/media/indexeddb.ts';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { SOUNDSCAPER_PROJECT_STORAGE_PROFILE } from '../src/soundscaper/editor-project-storage-profile.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createSoundscaperProjectStore } from '../src/soundscaper/editor-project-store.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createInstrumentedIndexedDB } from './helpers/instrumented-indexeddb.js';
import { createFixtureArray, createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sesx = `<sesx><session sampleRate="48000" audioChannelType="stereo"><tracks><audioTrack>
<audioClip fileID="voice" name="Recorded cut" startPoint="480" endPoint="488" sourceInPoint="2" sourceOutPoint="10"/>
<audioClip fileID="missing" name="Unavailable cut" startPoint="720" endPoint="724" sourceInPoint="13" sourceOutPoint="17"/>
</audioTrack></tracks></session><files>
<file id="voice" relativePath="Voice.wav"/><file id="missing" relativePath="Originals/Unavailable.wav"/>
</files></sesx>`;

test('Scape File Save As and fresh or unchanged File Open keep an intentional offline Audition edit', async context => {
	const native = createSoundscaperScapeNativeRuntime();
	const pcm = createFixtureSamples(12, (frame) => frame === 2 ? -0 : (frame - 7) / 16);
	const companion = new File([Uint8Array.from(encodeWav([pcm], { sampleRate: 48_000, float: true }))],
		'Voice.wav', { type: 'audio/wav' });
	const saves: Blob[] = [];
	const files = {
		...createAudioEditorFileService(),
		saveFile: async (request: { blob?: Blob; suggestedName?: string } = {}) => {
			assert.ok(request.blob instanceof Blob);
			saves.push(request.blob);
			return { method: 'download' as const, fileName: request.suggestedName ?? 'Session.sscape', size: request.blob.size };
		},
	};
	const indexedDB = createInstrumentedIndexedDB();
	const { databaseName } = editorProjectStorageProfileNames(SOUNDSCAPER_PROJECT_STORAGE_PROFILE);
	const senderStore = createSoundscaperProjectStore({ indexedDB, preferOpfs: false });
	const sender = await controllerSession(context, {
		store: senderStore, fileService: files, adaptAudacityProject: importSoundscaperAudacityProject, scapeProjectRuntime: native,
	});
	const auditionFile = new File([sesx], 'Session.sesx');
	await openWorkspaceProjectFile(sender.controller, auditionFile, () => assert.fail('Unexpected Scape open'), undefined, undefined, {
		mediaFiles: [companion],
		requestBrowserMedia: async ({ missingNames }) => {
			assert.deepEqual(missingNames, ['Unavailable.wav']);
			return { kind: 'offline' };
		},
	});
	const original: unknown = sender.controller.project;
	assert.ok(validateSoundscaperProject(original));
	const offline = original.sources.find(isOfflineInterchangeAudioSource);
	const online = original.sources.find(source => !isOfflineInterchangeAudioSource(source));
	assert.ok(offline?.kind === 'audio' && online?.kind === 'audio');
	assert.equal(await senderStore.getSourceMetadata(offline.storageKey), null);
	const saved = await sender.controller.actions.project.saveScape({ useFileSystemAccess: false });
	assert.ok('manifest' in saved);
	assert.equal(saves.length, 1);
	const [blob] = saves;
	assert.ok(blob);
	const assets: unknown = saved.manifest.assets;
	assert.ok(Array.isArray(assets));
	assert.deepEqual(assets.map((asset: unknown) => {
		assert.ok(asset && typeof asset === 'object' && 'sourceId' in asset && 'kind' in asset && 'encoding' in asset);
		return [asset.sourceId, asset.kind, asset.encoding];
	}), [
		[online.id, 'audio', 'audio-f32le-chunks-v1'],
		[offline.id, 'audio', 'offline-audio-reference-v1'],
	]);

	// An unrelated loss in the sender's working copy must still prevent a
	// portable save after the authorized offline edit is admitted.
	const database = await request(indexedDB.open(databaseName) as unknown as IDBRequest<IDBDatabase>);
	await transact(database, 'sourceChunks', 'readwrite', stores => request(stores.sourceChunks!.clear()));
	assert.ok(await senderStore.getSourceMetadata(online.storageKey));
	await assert.rejects(sender.controller.actions.project.saveScape({ useFileSystemAccess: false }),
		{ name: PcmStorageCorruptionError.name, code: 'PCM_RECORD_GEOMETRY' });
	assert.equal(saves.length, 1);

	const recipient = await controllerSession(context, { fileService: files, scapeProjectRuntime: native });
	const writes = context.mock.method(recipient.store, 'beginSourceWrite');
	const archive = new File([blob], 'Session.sscape');
	const openArchive = () => openWorkspaceProjectFile(recipient.controller, archive,
		file => recipient.controller.actions.project.openScapeFile(file, () => assert.fail('Unexpected collision decision')));
	for (let opening = 0; opening < 2; opening += 1) {
		const result = await openArchive();
		assert.ok(result && typeof result === 'object' && !('cancelled' in result));
		const project: unknown = recipient.controller.project;
		assert.ok(validateSoundscaperProject(project));
		assert.equal(project.id, original.id);
		assert.equal(recipient.controller.getSnapshot().readOnly, false);
		assert.deepEqual(project.clips.map(({ timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames }) =>
			[timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames]), [[480, 8, 2, 8], [720, 4, 13, 4]]);
		assert.deepEqual(project.sources, original.sources);
		assert.equal(await recipient.store.getSourceMetadata(offline.storageKey), null);
		assert.deepEqual((await recipient.store.readSourceChunk(online.storageKey, 0))?.channels[0], pcm);
		assert.deepEqual(writes.mock.calls.map(call => call.arguments[0]), [online.storageKey]);
	}

	// Another document can add a recording under the same store key. Its
	// samples are still unrelated to the offline edit in the opened document.
	const foreign = await recipient.store.beginSourceWrite(offline.storageKey, offline);
	await foreign.write(createFixtureArray(offline.channelCount, () => new Float32Array(17).fill(.75)));
	await foreign.commit();
	const offlineClip = original.clips.find(clip => clip.sourceId === offline.id);
	assert.ok(offlineClip);
	assert.equal(await recipient.controller.actions.timeline.requestWaveformPcmWindow(offlineClip.id, { startFrame: 0, endFrame: 4 }), null);
	assert.deepEqual(recipient.controller.getSnapshot().missingSourceIds, [offline.id]);
	const reused = await openArchive();
	assert.ok(reused && typeof reused === 'object' && !('cancelled' in reused));
	assert.equal(recipient.controller.project?.id, original.id);
	assert.deepEqual(recipient.controller.getSnapshot().missingSourceIds, [offline.id]);
	assert.equal(await recipient.controller.actions.timeline.requestWaveformPcmWindow(offlineClip.id, { startFrame: 0, endFrame: 4 }), null);
	assert.deepEqual((await recipient.store.readSourceChunk(offline.storageKey, 0))?.channels[0], new Float32Array(17).fill(.75));
	const recopied = await recipient.controller.actions.project.saveScape({ useFileSystemAccess: false });
	assert.ok('manifest' in recopied);
	assert.deepEqual(recopied.manifest.assets, assets);
	assert.equal(saves.length, 2);

});


test('Desktop Save project streams a portable Scape file with offline edits and exact available audio', async context => {
	const pcm = Float32Array.of(.25, -.5, .75, .125);
	const project = createSoundscaperProject({
		title: 'Session', sampleRate: 48_000,
		sources: [{ id: 'recording', frameCount: pcm.length, channelCount: 1, sampleRate: 48_000 },
			{ id: 'missing', frameCount: 17, channelCount: 1, sampleRate: 48_000,
				opaqueExtensions: { 'soundscaper.interchange': { format: 'sesx', mediaId: 'original', offline: true } } }],
		tracks: [{ id: 'voice', clipIds: ['available-cut', 'offline-cut'] }],
		clips: [{ id: 'available-cut', sourceId: 'recording', timelineStartFrame: 480, sourceDurationFrames: 4, durationFrames: 4 },
			{ id: 'offline-cut', sourceId: 'missing', timelineStartFrame: 720, sourceStartFrame: 13, sourceDurationFrames: 4, durationFrames: 4 }],
	});
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let size = 0;
	let published = false;
	const desktopFiles = createAudioEditorFileService({ bridge: {
		async chooseSaveTarget() { return { id: 'local-save', name: 'Session.sscape' }; },
		async beginWrite() { return { writeId: 'archive-stream', chunkSize: 257 }; },
		async writeChunk({ offset, bytes }: { offset: number; bytes: Uint8Array }) {
			assert.equal(offset, size);
			chunks.push(Uint8Array.from(bytes));
			size += bytes.byteLength;
			return { nextOffset: size };
		},
		async finishWrite() { published = true; return { byteLength: size }; },
		async abortWrite() { assert.fail('Unexpected archive stream abort'); },
	} });
	const native = createSoundscaperScapeNativeRuntime();
	const desktop = await controllerSession(context, { fileService: desktopFiles, scapeProjectRuntime: native });
	const original = project.sources.find(source => source.id === 'recording');
	assert.ok(original?.kind === 'audio');
	const writer = await desktop.store.beginSourceWrite(original.storageKey, original);
	await writer.write([pcm]);
	await writer.commit();
	await desktop.controller.actions.project.open(project);
	const saved = await desktop.controller.actions.project.saveScape();
	assert.ok('manifest' in saved && published && chunks.length > 1);
	const recipient = await controllerSession(context, { scapeProjectRuntime: native });
	const file = new File(chunks, 'Session.sscape');
	await recipient.controller.actions.project.openScapeFile(file, () => assert.fail('Unexpected collision decision'));
	const copied: unknown = recipient.controller.project;
	assert.ok(validateSoundscaperProject(copied));
	assert.deepEqual(copied.clips, project.clips);
	assert.deepEqual((await recipient.store.readSourceChunk(original.storageKey, 0))?.channels[0], pcm);
	const offline = copied.sources.find(isOfflineInterchangeAudioSource);
	assert.ok(offline);
	assert.equal(await recipient.store.getSourceMetadata(offline.storageKey), null);
});

test('Scape keeps an offline source with a maximum-length Unicode source ID', async context => {
	const id = '音'.repeat(160);
	const project = createSoundscaperProject({
		title: 'Long source ID', sampleRate: 48_000,
		sources: [{ id, frameCount: 17, channelCount: 1, sampleRate: 48_000,
			opaqueExtensions: { 'soundscaper.interchange': { format: 'sesx', mediaId: 'original', offline: true } } }],
		tracks: [{ id: 'voice', clipIds: ['offline-cut'] }],
		clips: [{ id: 'offline-cut', sourceId: id, timelineStartFrame: 720, sourceStartFrame: 13, sourceDurationFrames: 4, durationFrames: 4 }],
	});
	const native = createSoundscaperScapeNativeRuntime();
	const { controller, store } = await controllerSession(context, { scapeProjectRuntime: native });
	const archive = await native.exportScapeProject(project, store);
	assert.ok(archive.blob instanceof Blob);
	await controller.actions.project.openScapeFile(new File([archive.blob], 'Long source ID.sscape'),
		() => assert.fail('Unexpected collision decision'));
	const reopened: unknown = controller.project;
	assert.ok(validateSoundscaperProject(reopened));
	assert.equal(reopened.clips[0]?.sourceId, id);
	assert.equal(reopened.clips[0]?.sourceStartFrame, 13);
	assert.equal(await store.getSourceMetadata(id), null);
});
