/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { BlobReader, BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js/index-native.js';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { ardourSession, soundcraftSession } from './helpers/native-daw-import-fixtures.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { registerDesktopReadCapability } from '../src/common/editor/desktop-read-capability-registry.ts';
import { acceptsFile, mimeTypeForPath } from '../desktop/validation.js';
import { ardourInterleavedMonoSession } from './helpers/ardour-interleaved-mono-fixture.ts';

function ids() { let next = 0; return (prefix: string) => `${prefix}-${++next}`; }
function audio(): File {
	return new File([encodeWav([new Float32Array(48000).fill(0.25)], { sampleRate: 48000, float: true }) as Uint8Array<ArrayBuffer>], 'voice.wav');
}
async function session(extension: string): Promise<File> {
	if (extension === 'ardour') return new File([ardourSession(true)], 'voice.ardour');
	const text = JSON.stringify(soundcraftSession());
	if (extension === 'scraft') return new File([text], 'voice.scraft');
	const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
	await writer.add('voice.scraft', new TextReader(text));
	await writer.add('Audio Files/voice.wav', new BlobReader(audio()));
	return new File([await writer.close()], 'voice.scraftz');
}

for (const extension of ['ardour', 'scraft', 'scraftz']) {
	test(`${extension} imports PCM before activation and is admitted by desktop Open and Import`, async () => {
		assert.ok(acceptsFile('project', `/session/voice.${extension}`));
		assert.ok(acceptsFile('media', `/session/voice.${extension}`));
		assert.equal(acceptsFile('audio-video', `/session/voice.${extension}`), false);
		assert.notEqual(mimeTypeForPath(`/session/voice.${extension}`), 'application/octet-stream');
		let frames = 0, committed = false;
		const fixture = createFixture({ createStableId: ids() });
		fixture.runtime.store.beginSourceWrite = async () => ({
			write: async channels => { frames += channels[0]!.length; assert.equal(channels[0]![0], 0.25); },
			commit: async () => { committed = true; }, abort: async () => undefined,
		});
		const result = await createNativeProjectService(fixture.runtime).openInterchange(await session(extension), { mediaFiles: extension === 'scraftz' ? [] : [audio()] });
		assert.ok(result);
		assert.equal(frames, 48000); assert.equal(committed, true);
		assert.equal(result.project.clips.length, 1);
		const clip = result.project.clips[0]!;
		assert.ok('sourceStartFrame' in clip && 'durationFrames' in clip);
		assert.equal(clip.sourceStartFrame, 12000);
		assert.equal(clip.durationFrames, 24000);
		assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
		assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
		assert.equal(fixture.state.importing, false);
	});

	test(`${extension} failed activation removes staged audio and finishes import`, async () => {
		const deleted: string[] = [];
		const fixture = createFixture({ createStableId: ids(), switchProject: async () => { throw new Error('activation failed'); } });
		fixture.runtime.store.deleteSource = async id => { deleted.push(id); };
		await assert.rejects(createNativeProjectService(fixture.runtime).openInterchange(await session(extension), { mediaFiles: [audio()] }), /activation failed/u);
		assert.equal(deleted.length, 1); assert.equal(fixture.state.importing, false);
	});
}

for (const includeRender of [true, false]) test(`Ardour retains a stretched and shifted region ${includeRender ? 'with its rendered recording' : 'offline when only the original is available'}`, async () => {
	const renderName = 'voice@150-90.wav';
	const xml = ardourSession(true)
		.replace('</Sources>', `<Source id="11" name="${renderName}" type="audio" channel="0"/></Sources>`)
		.replace('source-0="10" channels="1"', 'source-0="11" master-source-0="10" channels="1" stretch="1.5" shift="0.9"');
	const render = new File([Uint8Array.from(encodeWav([new Float32Array(48000).fill(.375)], {
		sampleRate: 48000, float: true,
	}))], renderName, { type: 'audio/wav' });
	const fixture = createFixture({ createStableId: ids() });
	const samples: number[] = [];
	fixture.runtime.store.beginSourceWrite = async () => ({
		write: async channels => { samples.push(channels[0]![0]!); },
		commit: async () => undefined, abort: async () => undefined,
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([xml], 'rendered.ardour'), {
		mediaFiles: includeRender ? [audio(), render] : [audio()],
	});
	assert.ok(result);
	assert.deepEqual(result.companionFiles, includeRender ? [render] : []);
	assert.deepEqual(samples, includeRender ? [.375] : []);
	assert.equal(result.project.clips.length, 1);
	const clip = result.project.clips[0]!;
	assert.ok('timelineStartFrame' in clip && 'sourceStartFrame' in clip && 'durationFrames' in clip);
	assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames], [24000, 12000, 24000]);
	assert.equal(result.project.sources[0]?.name, renderName);
	assert.ok(result.report.items.some(item => item.code === 'ardour.rendered-region-converted'));
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), !includeRender);
});

test('Ardour stereo regions stage physical channels in the authored order', async () => {
	const xml = ardourSession(true)
		.replace('</Sources>', '<Source id="11" name="voice.wav" type="audio" channel="1"/></Sources>')
		.replace('source-0="10" channels="1"', 'source-0="11" source-1="10" channels="2"');
	const encoded = encodeWav([new Float32Array(48_000).fill(.125), new Float32Array(48_000).fill(.375)],
		{ sampleRate: 48_000, float: true });
	const fixture = createFixture({ createStableId: ids() });
	const samples: number[][] = [];
	fixture.runtime.store.beginSourceWrite = async () => ({
		write: async channels => { samples.push(channels.map(channel => channel[0]!)); },
		commit: async () => undefined, abort: async () => undefined,
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([xml], 'swapped.ardour'), {
		mediaFiles: [new File([Uint8Array.from(encoded)], 'voice.wav', { type: 'audio/wav' })],
	});
	assert.ok(result);
	assert.deepEqual(samples, [[.375, .125]]);
	assert.equal(result.project.clips.length, 1);
	const source = result.project.sources[0];
	assert.ok(source?.kind === 'audio');
	assert.equal(source.channelCount, 2);
});

for (const missingLeft of [true, false]) test(`Ardour keeps the missing ${missingLeft ? 'left' : 'right'} source record offline and stages the other channel`, async () => {
	const xml = ardourSession(true).replace('source-0="10" channels="1"',
		`source-0="${missingLeft ? 99 : 10}" source-1="${missingLeft ? 10 : 99}" channels="2"`);
	const fixture = createFixture({ createStableId: ids() });
	const samples: number[][] = [];
	fixture.runtime.store.beginSourceWrite = async () => ({
		write: async channels => { samples.push(channels.map(channel => channel[0]!)); },
		commit: async () => undefined, abort: async () => undefined,
	});
	const voice = audio();
	const unrelated = channelCompanion('Missing Ardour audio source 99', [.625]);
	const result = await createNativeProjectService(fixture.runtime).openInterchange(new File([xml], 'incomplete.ardour'), {
		mediaFiles: [unrelated, voice],
	});
	assert.ok(result);
	assert.deepEqual(result.companionFiles, [voice]);
	assert.deepEqual(samples, [[.25]]);
	const imported = result.project;
	assert.ok(validateCurrentAudioEditorProject(imported));
	const { clips, tracks, sources } = imported;
	assert.deepEqual(tracks.map(track => track.pan), [-1, 1]);
	const offline = sources.find(source => source.name === unrelated.name);
	assert.ok(offline?.kind === 'audio');
	assert.equal(offline.channelCount, 1);
	assert.equal(offline.frameCount, 36_000);
	assert.deepEqual(clips.map(clip => {
		assert.ok('timelineStartFrame' in clip && 'sourceStartFrame' in clip && 'durationFrames' in clip);
		return [clip.sourceId === offline.id, clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames, clip.gain];
	}), [[missingLeft, 24_000, 12_000, 24_000, .75], [!missingLeft, 24_000, 12_000, 24_000, .75]]);
	const diagnostic = result.report.items.find(item => item.code === 'ardour.media-missing');
	assert.ok(diagnostic);
	assert.equal(diagnostic.severity, 'warning');
	assert.equal(diagnostic.data.path, '');
	assert.equal(diagnostic.data.missingSourceRecord, true);
});

function channelCompanion(name: string, values: readonly number[]) {
	return new File([Uint8Array.from(encodeWav(values.map(value => new Float32Array(4_800).fill(value)),
		{ sampleRate: 48_000, float: true }))], name, { type: 'audio/wav' });
}

for (const useAlias of [false, true]) test(`Ardour handles an incompatible selected channel layout with ${useAlias ? 'an authored alias' : 'offline timing'}`, async () => {
	const fixture = createFixture({ createStableId: ids() });
	const writtenChannels: number[][] = [];
	fixture.runtime.store.beginSourceWrite = async () => ({
		write: async channels => { writtenChannels.push(channels.map(channel => channel[0]!)); },
		commit: async () => undefined, abort: async () => undefined,
	});
	const file = new File([ardourInterleavedMonoSession(true)], 'Channels.ardour');
	const mono = channelCompanion('stereo.wav', [.125]);
	const alias = channelCompanion('sounds/stereo.wav', [.25, .375]);
	const result = await createNativeProjectService(fixture.runtime).openInterchange(file, { mediaFiles: useAlias ? [mono, alias] : [mono] });
	assert.ok(result);
	assert.deepEqual(result.companionFiles, useAlias ? [mono, alias] : [mono]);
	assert.deepEqual(writtenChannels, useAlias ? [[.125], [.25, .375]] : [[.125]]);
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
	assert.equal(result.project.clips.length, 2);
	const clip = result.project.clips[1];
	assert.ok(clip && 'timelineStartFrame' in clip && 'sourceStartFrame' in clip && 'durationFrames' in clip);
	assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames], [0, 0, 4_800]);
	const report = result.report.items.filter(item => item.code === 'ardour.media-missing');
	if (useAlias) assert.equal(report.length, 0);
	else {
		assert.equal(report.length, 1);
		assert.equal(report[0]?.severity, 'warning');
		assert.equal(report[0]?.scope.id, clip.sourceId);
		assert.deepEqual(report[0]?.data.requestedChannelIndices, [0, 1]);
		assert.equal(report[0]?.data.availableChannelCount, 1);
	}
});

for (const availableBesideSession of [true, false]) test(`Ardour recovers a mismatched native channel selection ${availableBesideSession ? 'through a declared path' : 'from the chosen media folder'}`, async () => {
	const fixture = createFixture({ createStableId: ids() });
	const file = new File([ardourInterleavedMonoSession(false, 1)], 'Channels.ardour');
	const sessionReadId = 'c'.repeat(64);
	registerDesktopReadCapability(file, sessionReadId);
	const originalPath = 'interchange/Interleaved channel views/audiofiles/stereo.wav';
	const calls: string[] = [];
	const released: string[] = [];
	let activeRead: string | null = null;
	let inspectedRightChannel: number | undefined;
	fixture.runtime.fileService.resolveSesxMedia = async request => {
		assert.equal(request.sessionReadId, sessionReadId);
		assert.equal(activeRead, null);
		calls.push(request.mediaRootId ? `${request.mediaRootId}:${request.relativePath}` : request.relativePath);
		const compatible = Boolean(request.mediaRootId) && request.selectedMediaRootOnly === true
			|| request.relativePath === 'stereo.wav' && availableBesideSession;
		if (!compatible && request.relativePath !== originalPath) return { status: 'missing' };
		const descriptor = { id: compatible ? 'stereo-read' : 'mono-read', readProfile: 'linked-audio-range-v1' as const,
			name: 'stereo.wav', mimeType: 'audio/wav', url: 'https://example.test/owned-read', size: 40_000, lastModified: 0 };
		activeRead = descriptor.id;
		return { status: 'found', descriptor };
	};
	fixture.runtime.fileService.withReadDescriptors = async (descriptors, _options, consume) => {
		assert.equal(descriptors[0]?.id, activeRead);
		try {
			return await consume([activeRead === 'stereo-read' ? channelCompanion('stereo.wav', [.25, .375]) : channelCompanion('stereo.wav', [.125])]);
		} finally {
			assert.ok(activeRead); released.push(activeRead); activeRead = null;
		}
	};
	fixture.runtime.fileService.chooseSesxMediaFolder = async () => {
		assert.equal(activeRead, null);
		assert.equal(availableBesideSession, false);
		calls.push('choose-folder');
		return { status: 'selected', mediaRootId: 'approved-folder' };
	};
	fixture.runtime.fileService.releaseSesxSession = async id => { assert.equal(activeRead, null); released.push(id); return true; };
	fixture.runtime.store.beginSourceWrite = async () => ({
		write: async channels => { inspectedRightChannel = channels[0]?.[0]; },
		commit: async () => undefined, abort: async () => undefined,
	});
	const result = await createNativeProjectService(fixture.runtime).openInterchange(file);
	assert.ok(result);
	assert.deepEqual(calls, availableBesideSession ? [originalPath, 'stereo.wav']
		: [originalPath, 'stereo.wav', 'choose-folder', `approved-folder:${originalPath}`]);
	assert.deepEqual(released, ['mono-read', 'stereo-read', sessionReadId]);
	assert.equal(inspectedRightChannel, .375);
	assert.equal(result.report.items.some(item => item.disposition === 'missing'), false);
});
