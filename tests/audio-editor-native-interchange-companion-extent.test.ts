/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAafExport } from '../src/common/editor/aaf-export.ts';
import { isUnboundInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import type { NativeProjectClip } from '../src/common/editor/controller/document/native-project-types.ts';
import { registerDesktopReadCapability } from '../src/common/editor/desktop-read-capability-registry.ts';
import { createOmfExport } from '../src/common/editor/omf-export.ts';
import { validateCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createReferenceAaf } from './helpers/aaf-reference.ts';
import { hindenburgSession } from './helpers/hindenburg-import-fixture.ts';
import { createFixture } from './helpers/native-project-service-fixture.ts';
import { proToolsFixture } from './helpers/protools-import-fixture.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

const EDL = ['TITLE: Audio', 'FCM: NON-DROP FRAME', '* FPS: 25/1',
	'001 VOICE A C 00:00:00:06 00:00:00:18 00:00:01:00 00:00:01:12',
	'* FROM CLIP NAME: voice alternate.wav', '* SOURCE FILE: voice.wav'].join('\n');

const FCPXML = `<fcpxml version="1.10"><resources>
	<format id="format" frameDuration="1/25s"/>
	<asset id="asset" name="voice alternate.wav" hasAudio="1" duration="1s">
		<media-rep kind="original-media" src="file:///old/voice.wav"/>
	</asset></resources><library><event><project name="Cut"><sequence format="format"><spine>
	<asset-clip ref="asset" start="1/4s" offset="1/2s" duration="1/2s"/>
	</spine></sequence></project></event></library></fcpxml>`;

const NHSX = hindenburgSession().replace('Name="voice.wav"', 'Name="voice alternate.wav" Path="recordings/voice.wav"');

function fixture() {
	let next = 0;
	const { runtime } = createFixture({ createStableId: prefix => `${prefix}-${++next}` });
	const samples: number[] = [];
	const committed: string[] = [];
	runtime.store.beginSourceWrite = async id => ({
		write: async channels => { samples.push(channels[0]![0]!); },
		commit: async () => { committed.push(id); },
		abort: async () => undefined,
	});
	return { runtime, samples, committed };
}

function wave(name: string, rate: number, frames: number, channels: number, sample: number) {
	const pcm = createFixtureArray(channels, () => new Float32Array(frames).fill(sample));
	return new File([Uint8Array.from(encodeWav(pcm, { sampleRate: rate, float: true }))], name);
}

function geometry(clip: NativeProjectClip) {
	assert.ok('timelineStartFrame' in clip && 'sourceStartFrame' in clip && 'durationFrames' in clip && 'sourceDurationFrames' in clip);
	return [clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames, clip.sourceDurationFrames];
}

const ALTERNATE_MEDIA_CASES = [
	['aaf', () => new File([Uint8Array.from(createReferenceAaf('linked-alternate'))], 'dialogue.aaf'),
		'Voice.wav', 'Voice backup.wav', 44_100, 1, 5512, [24_000, 11_025, 24_000, 22_050]],
	['adl', () => new File([readFileSync(new URL('./fixtures/aes31/voice.adl', import.meta.url), 'utf8')], 'dialogue.adl'),
		'voice.wav', 'Voice', 48_000, 2, 8, [7, 17, 48_003, 48_003]],
	['edl', () => new File([EDL], 'dialogue.edl'), 'voice.wav', 'voice alternate.wav', 48_000, 1, 6000, [0, 11_520, 23_040, 23_040]],
	['fcpxml', () => new File([FCPXML], 'dialogue.fcpxml'), 'voice.wav', 'voice alternate.wav', 48_000, 1, 6000, [24_000, 12_000, 24_000, 24_000]],
	['hindenburg', () => new File([NHSX], 'dialogue.nhsx'), 'voice.wav', 'voice alternate.wav', 48_000, 1, 6000, [24_000, 12_000, 24_000, 24_000]],
] as const;

for (const [format, file, primary, alias, rate, channels, cutoff, expected] of ALTERNATE_MEDIA_CASES) test(`${format} checks the authored alias when the exact WAV ends before any cut`, async () => {
	const { runtime, samples, committed } = fixture();
	const exact = wave(primary, rate, cutoff, channels, .25);
	const full = wave(alias, rate, rate * 2, channels, .5);
	const result = await createNativeProjectService(runtime).openInterchange(file(), { mediaFiles: [full, exact] });
	assert.ok(result);
	assert.deepEqual(result.companionFiles, [exact, full]);
	assert.deepEqual(result.project.clips.map(geometry), [expected]);
	assert.equal(result.project.sources[0]?.name, alias);
	assert.deepEqual(committed, [result.project.sources[0]?.id]);
	assert.ok(samples.length && samples.every(sample => sample === .5));
	assert.ok(!result.report.items.some(item => item.code === `${format}.media-missing` || item.code === `${format}.clip-out-of-range`));
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
});

for (const [format, file, primary, , rate, channels, , expected] of ALTERNATE_MEDIA_CASES) test(`${format} retains a missing audio tail at its authored timeline and source offsets`, async () => {
	const { runtime, samples, committed } = fixture();
	const [start, inPoint, duration, sourceDuration] = expected;
	const available = Math.floor(sourceDuration / 2);
	const retained = Math.floor(duration * available / sourceDuration);
	const exact = wave(primary, rate, inPoint + available, channels, .25);
	const result = await createNativeProjectService(runtime).openInterchange(file(), { mediaFiles: [exact] });
	assert.ok(result);
	assert.deepEqual(result.project.clips.map(geometry), [
		[start, inPoint, retained, available],
		[start + retained, inPoint + available, duration - retained, sourceDuration - available],
	]);
	const [original, offline] = result.project.sources;
	assert.ok(isUnboundInterchangeAudioSource(offline));
	assert.equal(offline.frameCount, inPoint + sourceDuration);
	assert.deepEqual(committed, [original?.id]);
	assert.ok(samples.length && samples.every(sample => sample === .25));
	assert.ok(result.report.items.some(item => item.code === `${format}.clip-tail-retained-offline` && item.disposition === 'missing'));
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
});

function linkedAudioFile(format: 'aaf' | 'omf', frameCount: number) {
	const write = format === 'aaf' ? createAafExport : createOmfExport;
	const result = write({ project: {
		title: 'Linked dialogue', sampleRate: 48_000,
		sources: [{ id: 'voice', kind: 'audio', name: 'voice.wav', frameCount, sampleRate: 48_000, channelCount: 1 }],
		clips: [{ id: 'cut', kind: 'audio', sourceId: 'voice', timelineStartFrame: 24_000, sourceStartFrame: 12_000, durationFrames: 24_000 }],
		tracks: [{ id: 'dialogue', type: 'audio', name: 'Dialogue', clipIds: ['cut'] }],
	} });
	return new File([Uint8Array.from(result.bytes)], `dialogue.${format}`);
}

for (const [format, file, path, extraPath] of [
	['omf', () => linkedAudioFile('omf', 48_000), 'voice.wav', null],
	['protools', () => new File([Uint8Array.from(proToolsFixture())], 'dialogue.ptx'), 'Audio Files/voice.wav', 'voice.wav'],
] as const) test(`${format} asks for approved media after an unusably short adjacent companion`, async () => {
	const input = file();
	const sessionReadId = 'a'.repeat(64);
	registerDesktopReadCapability(input, sessionReadId);
	const { runtime, samples, committed } = fixture();
	const adjacent = wave('voice.wav', 48_000, 6000, 1, .25);
	const full = wave('voice.wav', 48_000, 48_000, 1, .5);
	const lookups: string[] = [], released: string[] = [];
	runtime.fileService.resolveSesxMedia = async request => {
		assert.equal(request.sessionReadId, sessionReadId);
		const inFolder = request.mediaRootId === 'approved';
		const location = inFolder ? 'folder' : 'beside';
		assert.equal(Boolean(request.selectedMediaRootOnly), inFolder);
		lookups.push(`${location}:${request.relativePath}`);
		if (request.relativePath !== path) return { status: 'missing' };
		return { status: 'found', descriptor: { id: location, name: 'voice.wav', url: 'https://example.test/owned-read',
			readProfile: 'linked-audio-range-v1', mimeType: 'audio/wav', size: inFolder ? full.size : adjacent.size, lastModified: 0 } };
	};
	runtime.fileService.withReadDescriptors = async (descriptors, _options, consume) => {
		const id = descriptors[0]!.id;
		try { return await consume([id === 'folder' ? full : adjacent]); }
		finally { released.push(id); }
	};
	runtime.fileService.chooseSesxMediaFolder = async () => {
		assert.deepEqual(released, ['beside']);
		lookups.push('choose');
		return { status: 'selected', mediaRootId: 'approved' };
	};
	runtime.fileService.releaseSesxSession = async id => { released.push(id); return true; };
	const result = await createNativeProjectService(runtime).openInterchange(input);
	assert.ok(result);
	assert.deepEqual(lookups, [`beside:${path}`, ...(extraPath ? [`beside:${extraPath}`] : []), 'choose', `folder:${path}`]);
	assert.deepEqual(released, ['beside', 'folder', sessionReadId]);
	assert.deepEqual(result.project.clips.map(geometry), [[24_000, 12_000, 24_000, 24_000]]);
	assert.deepEqual(committed, [result.project.sources[0]?.id]);
	assert.ok(samples.length && samples.every(sample => sample === .5));
});

for (const format of ['aaf', 'omf'] as const) test(`${format} keeps completely offline cuts past the declared recording duration`, async () => {
	const file = linkedAudioFile(format, 18_000);
	const { runtime, samples, committed } = fixture();
	const result = await createNativeProjectService(runtime).openInterchange(file);
	assert.ok(result);
	assert.deepEqual(result.project.clips.map(geometry), [[24_000, 12_000, 24_000, 24_000]]);
	const [source] = result.project.sources;
	assert.ok(isUnboundInterchangeAudioSource(source));
	assert.equal(source.frameCount, 36_000);
	assert.ok(result.report.items.some(item => item.code === `${format}.media-missing` && item.data.placeholderGeometry === true));
	assert.ok(!result.report.items.some(item => item.code === `${format}.clip-source-extent-converted`));
	assert.deepEqual(samples, []);
	assert.deepEqual(committed, []);
	assert.ok(validateCurrentAudioEditorProject(result.project));
});

test('NHSX restores the complete offline cut when the audio pool duration ends before its in-point', async () => {
	const { runtime, samples, committed } = fixture();
	const file = new File([NHSX.replace('Duration="01.000"', 'Duration="00.100"')], 'dialogue.nhsx');
	const result = await createNativeProjectService(runtime).openInterchange(file);
	assert.ok(result);
	assert.deepEqual(result.project.clips.map(geometry), [[24_000, 12_000, 24_000, 24_000]]);
	const [source] = result.project.sources;
	assert.ok(source?.kind === 'audio');
	assert.equal(source.frameCount, 36_000);
	assert.ok(result.report.items.some(item => item.code === 'hindenburg.media-missing'));
	assert.ok(!result.report.items.some(item => item.code === 'hindenburg.clip-out-of-range' || item.code === 'hindenburg.clip-source-extent-converted'));
	assert.deepEqual(samples, []);
	assert.deepEqual(committed, []);
	assert.doesNotThrow(() => validateCurrentAudioEditorProject(result.project));
});
