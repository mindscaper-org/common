/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { createAdlExport } from '../src/common/editor/aes31-export.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import type { AudioClipLeaf } from '../src/common/editor/project-media-types.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';

const text = readFileSync(new URL('./fixtures/aes31/voice.adl', import.meta.url), 'utf8');
function ids() { let id = 0; return (prefix: string) => `${prefix}-${++id}`; }
function companion() {
	return new File([new Uint8Array(encodeWav([new Float32Array(96_000).fill(.125), new Float32Array(96_000).fill(.5)],
		{ sampleRate: 48_000, float: true }))], 'voice.wav');
}

test('ADL companion import materializes the selected source channel and preserves edit processing', async () => {
	const fixture = createFixture({ createStableId: ids() });
	let frames = 0;
	fixture.runtime.store.beginSourceWrite = async () => ({
		write: async channels => { assert.equal(channels.length, 1); assert.equal(channels[0]![0], .5); frames += channels[0]!.length; },
		commit: async () => undefined, abort: async () => undefined,
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([text], 'Voice.ADL'), { mediaFiles: [companion()] });
	assert.ok(result); assert.equal(frames, 96_000);
	const source = result.project.sources[0]!;
	assert.ok(source.kind === 'audio'); assert.equal(source.channelCount, 1);
	const clip = result.project.clips[0] as AudioClipLeaf;
	assert.equal(clip.sourceStartFrame, 17);
	assert.equal(clip.timelineStartFrame, 7);
	assert.equal(clip.fadeInFrames, 100);
	assert.ok(Math.abs(Number(clip.gain) - .5) < 1e-12);
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
});

test('ADL offline sources retain their channel count and editable cuts', async () => {
	const fixture = createFixture({ createStableId: ids() });
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([text], 'Voice.adl'));
	assert.ok(result); assert.equal(result.project.clips.length, 1);
	const source = result.project.sources[0]!;
	assert.ok(source.kind === 'audio'); assert.equal(source.channelCount, 1);
	assert.ok(result.report.items.some(item => item.disposition === 'missing'));
});

test('ADL retains a cut offline when its requested source channel is unavailable', async () => {
	const fixture = createFixture({ createStableId: ids() });
	fixture.runtime.store.beginSourceWrite = async () => assert.fail('A companion without the authored channel must not be stored.');
	const input = new File([text.replace('0001 2 3', '0001 3 3')], 'Voice.adl');
	const result = await createNativeProjectService(fixture.runtime).openInterchange(input, { mediaFiles: [companion()] });
	assert.ok(result);
	const clip = result.project.clips[0] as AudioClipLeaf;
	assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames], [7, 17, 48_003]);
	const report = result.report.items.find(item => item.code === 'adl.media-missing');
	assert.equal(report?.severity, 'warning');
	assert.equal(report?.data.availableChannelCount, 2);
	assert.deepEqual(report?.data.requestedChannelIndices, [2]);
	assert.equal(fixture.state.importing, false);
});

test('ADL import rolls back audio when activation fails', async () => {
	const fixture = createFixture({ createStableId: ids(), switchProject: async () => { throw new Error('activation failed'); } });
	await assert.rejects(createNativeProjectService(fixture.runtime).openInterchange(new File([text], 'Voice.adl'), { mediaFiles: [companion()] }),
		/activation failed/iu);
	assert.equal(fixture.deletedSources.length, 1);
	assert.equal(fixture.state.importing, false);
});

test('ADL channel selection also applies to streamed decoded companion audio', async () => {
	let frames = 0, disposed = false;
	const fixture = createFixture({ createStableId: ids(), prepareDawprojectAudio: async () => ({
		descriptor: { container: 'compressed-audio', frameCount: 96_000, channelCount: 2, sampleRate: 48_000, mimeType: 'audio/flac' },
		stream: async options => {
			for (let index = 0; index < 3; index++) await options.onChunk([new Float32Array(32_000).fill(.125), new Float32Array(32_000).fill(.5)]);
		}, dispose: () => { disposed = true; },
	}) });
	fixture.runtime.store.beginSourceWrite = async () => ({
		write: async channels => { assert.equal(channels.length, 1); assert.equal(channels[0]![0], .5); frames += channels[0]!.length; },
		commit: async () => undefined, abort: async () => undefined,
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([text], 'Voice.adl'), { mediaFiles: [new File(['encoded'], 'voice.wav')] });
	assert.ok(result); assert.equal(frames, 96_000); assert.equal(disposed, true);
});

test('ADL prefers the authored path and also relinks an explicitly named original', async () => {
	const sourceName = 'Boom take #07.wav';
	const exported = createAdlExport({ project: { title: 'Dialogue selects', sampleRate: 48_000,
		sources: [{ id: 's', kind: 'audio', name: sourceName, sampleRate: 48_000, frameCount: 96_000, channelCount: 2 }],
		tracks: [{ id: 'track', type: 'audio', clipIds: ['clip'] }],
		clips: [{ id: 'clip', kind: 'audio', sourceId: 's', timelineStartFrame: 7, durationFrames: 48_003, sourceStartFrame: 17 }],
	} });
	const path = exported.media[0]?.path;
	assert.equal(path, 'audio-0001.wav');
	const original = new File([companion()], sourceName);
	const staged = new File([companion()], path);
	for (const mediaFiles of [[original], [original, staged]]) {
		const preferred = mediaFiles.at(-1)!;
		const fixture = createFixture({ createStableId: ids() });
		const result = await createNativeProjectService(fixture.runtime).openInterchange(
			new File([exported.text], 'Voice.adl'), { mediaFiles },
		);
		assert.ok(result);
		assert.deepEqual(result.companionFiles, [preferred]);
		assert.equal(result.project.sources[0]?.name, preferred.name);
		assert.ok(!result.report.items.some(({ code }) => code === 'adl.media-missing'));
	}
});
