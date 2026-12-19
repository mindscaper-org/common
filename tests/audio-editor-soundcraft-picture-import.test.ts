/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { isDispositionReport, type DeliveryReportItem } from '../src/common/editor/delivery-report.ts';
import { FRAMESCAPER_PROJECT_RUNTIME_PROFILE as PROFILE } from '../src/framescaper/editor-project-runtime-profile.ts';
import { validateFramescaperProject } from '../src/framescaper/editor-project.ts';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { framescaperLifetimeController } from './helpers/framescaper-lifetime-controller-fixture.tsx';
import { soundcraftSession } from './helpers/native-daw-import-fixtures.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

function documentFixture(version: number, movies?: unknown) {
	const audio = soundcraftSession();
	const cut = { id: 60, name: 'Camera cut', start: 48_000, length: 48_000, content: { Video: { source: 30, offset: 9600 } } };
	return new File([JSON.stringify({ ...audio, format_version: version, frame_rate: 'Fps30',
		videos: movies ?? [{ id: 30, name: 'Camera', path: '/recordings/camera.webm',
			width: 1920, height: 1080, frame_rate: 25, duration: 10, codec: 'vp8' }],
		tracks: [...audio.tracks, { id: 22, name: 'Picture track', kind: 'Video', active_playlist: 1,
			playlists: [{ name: 'Unused', clips: [{ ...cut, id: 59, start: 0 }] }, { name: 'Active', clips: [cut] }] }],
	})], 'Camera.scraft');
}

function reportItems(value: unknown): readonly DeliveryReportItem[] {
	assert.ok(isDispositionReport(value));
	return value.items as readonly DeliveryReportItem[];
}

for (const version of [0, 1]) {
	test(`File Import preserves offline SoundCraft v${version} picture alongside audio in Framescaper`, async context => {
		const { controller, persisted } = await framescaperLifetimeController(context, true);
		await controller.actions.project.importFiles([documentFixture(version)]);
		const project = await persisted();
		assert.ok(validateFramescaperProject(PROFILE, project));
		assert.deepEqual(project.tracks.map(({ name, type }) => [name, type]), [['Dialogue', 'audio'], ['Picture track', 'video']]);
		const pictures = project.clips.filter(clip => clip.kind === 'video');
		assert.equal(pictures.length, 1);
		const [cut] = pictures;
		assert.ok(cut);
		assert.deepEqual([cut.title, cut.sequenceStartFrame, cut.sequenceFrameCount, cut.sourceInFrame, cut.sourceFrameCount],
			['Camera cut', 30, 30, 5, 25]);
		const source = project.sources.find(source => source.id === cut.sourceId);
		assert.ok(source?.kind === 'video');
		assert.equal(source.name, 'camera.webm');
		assert.equal(source.sourceFrameCount, 250);
		assert.deepEqual(source.frameRate, { num: 25, den: 1 });
		assert.deepEqual([source.width, source.height, source.hasAudio], [1920, 1080, false]);
		const items = reportItems(controller.getSnapshot().deliveryReport);
		assert.ok(items.some(item => item.code === 'soundcraft.media-missing' && item.scope.id === source.id));
		assert.ok(!items.some(item => item.code === 'soundcraft.videos-omitted'));
	});
}

test('Soundscaper retains simple picture with its basic native playback model even when the movie record is absent', async context => {
	const { controller } = await controllerSession(context);
	const result = await controller.actions.project.openInterchange(documentFixture(1, []));
	assert.ok(result);
	const project = result.project;
	assert.ok(validateSoundscaperProject(project));
	const cut = project.clips.find(clip => clip.kind === 'video');
	assert.ok(cut?.kind === 'video');
	assert.deepEqual([cut.sequenceStartFrame, cut.sequenceFrameCount, cut.sourceInFrame, cut.sourceFrameCount], [30, 30, 6, 30]);
	assert.ok(result.report.items.some(item => item.code === 'soundcraft.media-missing'
		&& item.scope.id === cut.sourceId && item.data.missingSourceRecord === true));
});

test('Soundscaper accepts offline EDL picture on its native picture track', async context => {
	const { controller } = await controllerSession(context);
	const input = ['TITLE: Picture',
		'001 CAMERA V C 00:00:00:00 00:00:01:00 00:00:01:00 00:00:02:00', '* SOURCE FILE: camera.webm'];
	const result = await controller.actions.project.openInterchange(new File([input.join('\n')], 'Picture.edl'));
	assert.ok(result && validateSoundscaperProject(result.project));
	assert.equal(result.project.tracks[0]?.type, 'video');
	assert.equal(result.project.clips[0]?.kind, 'video');
});

test('Ambiguous SoundCraft companions leave the cut offline even when it extends past the cached movie duration', async context => {
	const { controller } = await controllerSession(context);
	const input = documentFixture(1, [{ id: 30, name: 'Camera', path: '/recordings/camera.webm',
		width: 1920, height: 1080, frame_rate: 25, duration: 1 }]);
	const result = await controller.actions.project.openInterchange(input, {
		mediaFiles: [new File(['first'], 'camera.webm'), new File(['second'], 'camera.webm')],
	});
	assert.ok(result && validateSoundscaperProject(result.project));
	assert.equal(result.companionFiles.length, 0);
	const cut = result.project.clips.find(clip => clip.kind === 'video');
	assert.ok(cut?.kind === 'video');
	assert.deepEqual([cut.sequenceStartFrame, cut.sequenceFrameCount, cut.sourceInFrame, cut.sourceFrameCount], [30, 30, 5, 25]);
	const source = result.project.sources.find(source => source.id === cut.sourceId);
	assert.ok(source?.kind === 'video');
	assert.equal(source.sourceFrameCount, 30);
	assert.equal(source.timingAsset, null);
	assert.ok(result.report.items.some(item => item.code === 'soundcraft.media-missing' && item.scope.id === source.id));
});

test('Unusable SoundCraft movie records leave valid audio and offline cuts recoverable', async context => {
	const { controller } = await controllerSession(context);
	for (const movies of [{ id: 30 }, [null, { id: 12, path: 0 }]]) {
		const result = await controller.actions.project.openInterchange(documentFixture(1, movies));
		assert.ok(result && validateSoundscaperProject(result.project));
		assert.deepEqual(result.project.clips.map(clip => clip.kind), ['audio', 'video']);
		assert.ok(result.report.items.some(item => item.code === 'soundcraft.videos-omitted'));
		assert.ok(result.report.items.some(item => item.code === 'soundcraft.media-missing' && item.data.missingSourceRecord === true));
	}
});

test('SoundCraft duplicate movie IDs never bind the readable record to an ambiguous cut', async context => {
	const { controller } = await controllerSession(context);
	const movie = { id: 30, name: 'Camera', path: '/recordings/camera.webm', width: 1920, height: 1080, frame_rate: 25, duration: 10 };
	for (const movies of [[movie, { ...movie, path: 'other.webm' }], [{ id: 30, path: 17 }, movie], [movie, { id: 30, path: 17 }]]) {
		const input = documentFixture(1, movies);
		const result = await controller.actions.project.openInterchange(input, { mediaFiles: [new File(['fixture'], 'camera.webm')] });
		assert.ok(result && validateSoundscaperProject(result.project));
		const picture = result.project.sources.find(source => source.kind === 'video');
		assert.equal(picture?.name, 'Missing SoundCraft movie 30');
		assert.equal(result.companionFiles.length, 0);
		assert.ok(result.report.items.some(item => item.code === 'soundcraft.videos-omitted'
			&& item.data.reason === 'duplicate-id' && item.data.movieId === '30'));
	}
});

for (const family of ['framescaper', 'soundscaper'] as const) test(`File Import stages a SoundCraft movie with measured picture timing in ${family}`, async context => {
	const runtime = family === 'framescaper' ? await framescaperLifetimeController(context, true) : await controllerSession(context);
	const { controller } = runtime;
	const store = 'environment' in runtime ? runtime.environment.controllerStore : runtime.store;
	const bytes = Buffer.from(await readFile(new URL('./browser/fixtures/video-audio-first-long.mp4.base64', import.meta.url), 'utf8'), 'base64');
	const companion = new File([Uint8Array.from(bytes)], 'camera.mp4', { type: 'video/mp4' });
	const input = documentFixture(1, [{ id: 30, name: 'Camera', path: '/recordings/camera.mp4',
		width: 1920, height: 1080, frame_rate: 25, duration: 10 }]);
	// Node supplies the media element boundary. Production reads the original
	// MP4 packet timestamps and publishes both the body and timing asset.
	const video = new class extends EventTarget {
		readonly videoWidth = 64;
		readonly videoHeight = 32;
		readonly duration = 2;
		set src(_: string) { this.dispatchEvent(new Event('loadedmetadata')); }
	}();
	const document = Object.getOwnPropertyDescriptor(globalThis, 'document');
	Object.defineProperty(globalThis, 'document', { configurable: true, value: {
		createElement: (tag: string) => { assert.equal(tag, 'video'); return video; },
	} });
	try { await controller.actions.project.importFiles([input, companion]); }
	finally {
		if (document) Object.defineProperty(globalThis, 'document', document);
		else Reflect.deleteProperty(globalThis, 'document');
	}
	await controller.actions.project.flush();
	const project = controller.project;
	assert.ok(project);
	assert.ok(family === 'framescaper' ? validateFramescaperProject(PROFILE, project) : validateSoundscaperProject(project));
	assert.deepEqual(await store.loadProject(project.id), project);
	const cut = project.clips.find(clip => clip.kind === 'video');
	assert.ok(cut?.kind === 'video');
	assert.deepEqual([cut.sequenceStartFrame, cut.sequenceFrameCount, cut.sourceInFrame, cut.sourceFrameCount], [30, 30, 6, 30]);
	const source = project.sources.find(source => source.id === cut.sourceId);
	assert.ok(source?.kind === 'video' && source.timingAsset);
	assert.equal(source.timingDecision.mode, 'exact');
	assert.equal(source.sourceFrameCount, 60);
	assert.deepEqual([source.width, source.height, source.hasAudio], [64, 32, false]);
	const { characteristics } = source;
	assert.ok(characteristics && typeof characteristics === 'object'
		&& 'audioStreams' in characteristics && Array.isArray(characteristics.audioStreams));
	assert.equal(characteristics.audioStreams.length, 2);
	assert.ok('extractedAudioStreamIndex' in characteristics);
	assert.equal(characteristics.extractedAudioStreamIndex, null);
	const original = await store.loadMediaAsset(source.storageKey);
	assert.ok(original);
	assert.deepEqual(new Uint8Array(await original.arrayBuffer()), Uint8Array.from(bytes));
	assert.ok(!reportItems(controller.getSnapshot().deliveryReport).some(item => item.code === 'soundcraft.media-missing'
		&& item.scope.id === source.id));
});
