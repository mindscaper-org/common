/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isOfflineInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { createSoundscaperEphemeralProjectStore } from '../src/soundscaper/editor-project-store.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { rewriteScapeProjectDocument } from './helpers/scape-archive-rewrite.js';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

test('fresh and unchanged Scape File Open retain verified PCM beside a stale offline marker', async context => {
	const pcm = Float32Array.of(.125, -.25, .375, -.5);
	const source = createAudioSource({ id: 'legacy-has-pcm', name: 'Voice.wav', frameCount: pcm.length,
		channelCount: 1, sampleRate: 48_000 });
	const clip = createAudioClip({ id: 'spoken', title: 'Spoken', sourceId: source.id, timelineStartFrame: 480,
		durationFrames: pcm.length, sourceDurationFrames: pcm.length });
	const project = createSoundscaperProject({ id: 'legacy-offline-extension', sources: [source], clips: [clip],
		tracks: [createAudioTrack({ id: 'voice', clipIds: [clip.id] })] });
	const native = createSoundscaperScapeNativeRuntime();
	const sender = createSoundscaperEphemeralProjectStore();
	context.after(async () => { await sender.close(); });
	const writer = await sender.beginSourceWrite(source.storageKey, source);
	await writer.write([pcm]);
	await writer.commit();
	const archive = await native.exportScapeProject(project, sender);
	assert.ok(archive.blob);
	assert.equal(archive.manifest.assets[0]?.encoding, 'audio-f32le-chunks-v1');

	// This is the ordinary PCM layout emitted by pre-reference Scape writers
	// when a source record still carried interchange offline metadata.
	const reference = { format: 'sesx', mediaId: 'original-voice', path: 'Voice.wav' };
	const marked = await rewriteScapeProjectDocument(archive.blob, (document: unknown) => {
		assert.ok(validateSoundscaperProject(document));
		const [record] = document.sources;
		assert.ok(record);
		assert.equal(record.contentSha256, undefined);
		Object.assign(record.opaqueExtensions, { 'soundscaper.interchange': { ...reference, offline: true } });
	});
	const file = new File([marked], 'Previously saved.sscape');
	const recipient = await controllerSession(context, { scapeProjectRuntime: native });
	const writes = context.mock.method(recipient.store, 'beginSourceWrite');
	const read = await native.importScapeProject(file, recipient.store, { readDocumentOnly: true });
	assert.ok(validateSoundscaperProject(read.project));
	assert.ok(isOfflineInterchangeAudioSource(read.project.sources[0]));
	assert.equal(writes.mock.calls.length, 0);

	const open = () => openWorkspaceProjectFile(recipient.controller, file, input =>
		recipient.controller.actions.project.openScapeFile(input, () => assert.fail('Unexpected collision')));
	for (let opening = 0; opening < 2; opening += 1) {
		const result = await open();
		assert.ok(result && typeof result === 'object' && !('cancelled' in result));
		const reopened: unknown = recipient.controller.project;
		assert.ok(validateSoundscaperProject(reopened));
		assert.equal(reopened.id, project.id);
		const [owned] = reopened.sources;
		assert.ok(owned);
		assert.deepEqual(owned.opaqueExtensions['soundscaper.interchange'], { ...reference, offline: false });
		assert.equal(owned.contentSha256, undefined);
		assert.deepEqual(recipient.controller.getSnapshot().missingSourceIds, []);
		const waveform = await recipient.controller.actions.timeline.requestWaveformPcmWindow(clip.id, { startFrame: 0, endFrame: 4 });
		assert.ok(waveform && 'channels' in waveform);
		assert.deepEqual(waveform.channels[0], pcm);
		assert.deepEqual((await recipient.store.readSourceChunk(owned.storageKey, 0))?.channels[0], pcm);
		assert.deepEqual(writes.mock.calls.map(call => call.arguments[0]), [owned.storageKey]);
	}
});
