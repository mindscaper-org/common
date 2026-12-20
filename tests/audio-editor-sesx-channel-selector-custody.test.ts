/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { isOfflineInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { selectAudioEditorEditBlock } from '../src/common/editor/edit-blocking.ts';
import { unboundTimelineAudioSource } from '../src/common/editor/interchange-audio-binding.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { sesxDesktopHardwareFixture } from './helpers/sesx-desktop-hardware-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const sampleRate = 48_000;
const frames = 960;
const stereo = [new Float32Array(frames).fill(.125), new Float32Array(frames).fill(.375)];
const wide = [new Float32Array(frames).fill(.125), new Float32Array(frames).fill(.25),
	new Float32Array(frames).fill(-.375), new Float32Array(frames).fill(.625)];

function audition(maps: readonly (readonly number[])[]) {
	return `<sesx><session sampleRate="48000" audioChannelType="stereo"><tracks>${maps.map((map, index) => {
		const start = 1_000 * index;
		const channels = map.map((sourceIndex, index) => `<channel index="${index}" sourceIndex="${sourceIndex}"/>`);
		return `<audioTrack><trackParameters><name>Layout ${index}</name></trackParameters>
			<trackAudioParameters audioChannelType="${map.length === 1 ? 'mono' : 'stereo'}"/>
			<audioClip fileID="recording" name="Cut ${index}" startPoint="${start}" endPoint="${start + 480}" sourceInPoint="4" sourceOutPoint="484">
			<channelMap>${channels.reverse().join('')}</channelMap></audioClip></audioTrack>`;
	}).join('')}</tracks></session><files><file id="recording" relativePath="Stereo.wav"/></files></sesx>`;
}

function reportCodes(value: unknown): readonly string[] {
	assert.ok(value && typeof value === 'object' && 'items' in value && Array.isArray(value.items));
	return value.items.map(item => String(item.code));
}

for (const platform of ['browser', 'desktop'] as const) for (const [label, pcm, maps] of [
	['stereo', stereo, [[0, 1], [1], [1, 0]]],
	['four physical channels', wide, [[3, 1]]],
] as const) test(`stock ${platform} Audition Open preserves explicit ${label} maps`, async context => {
	const sessionXml = audition(maps);
	const wave = Uint8Array.from(encodeWav(pcm, { sampleRate, float: true }));
	const companion = new File([wave], 'Stereo.wav', { type: 'audio/wav' });
	const desktop = platform === 'desktop' ? await sesxDesktopHardwareFixture(sessionXml, wave, { selectedMediaFolder: null }) : null;
	if (desktop) context.after(desktop.close);
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, {
		adaptAudacityProject: importSoundscaperAudacityProject, scapeProjectRuntime: createSoundscaperScapeNativeRuntime(),
		engine, engineFactory: native.createEngine, ...(desktop ? { fileService: desktop.fileService } : {}),
	});
	const browserRequests: string[][] = [];
	if (desktop) {
		const descriptors = await desktop.fileService.chooseFiles({ purpose: 'project', multiple: false });
		await desktop.fileService.withReadDescriptors(descriptors, {}, async (files: readonly File[]) => {
			assert.ok(files[0]); await openWorkspaceProjectFile(controller, files[0], () => assert.fail('Unexpected Scape open.'));
		});
		assert.equal(desktop.releasedSessions.length, 1);
		assert.equal(desktop.releasedReads.length, 2);
		assert.ok(desktop.requests.some(request => request.url.endsWith('/Stereo.wav')));
		assert.ok(desktop.requests.every(request => request.status === 206 && /^bytes=\d+-\d+$/u.test(request.range ?? '')));
	} else {
		await openWorkspaceProjectFile(controller, new File([sessionXml], 'Selection.sesx'), () => assert.fail('Unexpected Scape open.'), undefined, undefined, {
			mediaFiles: [companion], requestBrowserMedia: async ({ missingNames }) => {
				browserRequests.push([...missingNames]);
				return { kind: 'offline' };
			},
		});
	}
	const project = clipboardProject(controller.project);
	assert.deepEqual(project.clips.map(clip => {
		assert.ok(clip.kind === 'audio');
		return [clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames];
	}), maps.map((_, index) => [1_000 * index, 480, 4, 480]));
	const codes = reportCodes(controller.getSnapshot().deliveryReport);
	assert.equal(project.sources.length, maps.length);
	assert.equal(codes.includes('sesx.channel-map-omitted'), false);
	assert.equal(codes.includes('sesx.media-unsupported'), false);
	assert.deepEqual(browserRequests, []);
	for (const [index, clip] of project.clips.entries()) {
		assert.ok(clip.kind === 'audio');
		const source = project.sources.find(source => source.id === clip.sourceId);
		assert.ok(source?.kind === 'audio' && !isOfflineInterchangeAudioSource(source));
		assert.deepEqual(await readCustodyPcm(store, source), maps[index]!.map(channel => pcm[channel]));
	}
	const rendered = await engine.renderMix({ startFrame: 0, endFrame: (maps.length - 1) * 1_000 + 480 });
	assert.ok(rendered instanceof AudioBuffer);
	for (const [index, map] of maps.entries()) {
		const frame = 1_000 * index + 240;
		const expected = map.length === 1 ? [pcm[map[0]!]![0]! * Math.SQRT1_2, pcm[map[0]!]![0]! * Math.SQRT1_2]
			: map.map(channel => pcm[channel]![0]!);
		for (const [channel, value] of expected.entries()) assert.ok(Math.abs(rendered.getChannelData(channel)[frame]! - value) < 1e-6);
	}
	const archive = createSoundscaperScapeNativeRuntime();
	const saved = await archive.exportScapeProject(project, store);
	assert.ok(saved.blob);
	const recipient = await controllerSession(context, { scapeProjectRuntime: archive });
	await recipient.controller.actions.project.openScapeFile(new File([saved.blob], 'Selection.sscape'),
		() => assert.fail('Unexpected collision for a fresh Scape store.'));
	const reopened = clipboardProject(recipient.controller.project);
	assert.deepEqual(reopened.clips, project.clips);
	for (const [index, clip] of reopened.clips.entries()) {
		assert.ok(clip.kind === 'audio');
		const source = reopened.sources.find(source => source.id === clip.sourceId);
		assert.ok(source?.kind === 'audio');
		assert.deepEqual(await readCustodyPcm(recipient.store, source), maps[index]!.map(channel => pcm[channel]));
	}
});

for (const platform of ['browser', 'desktop'] as const) {
	test(`stock ${platform} Audition Open retains a malformed map offline without asking for media`, async context => {
		const xml = audition([[0, 1]]).replace('<channel index="1" sourceIndex="1"/>', '<channel index="0" sourceIndex="1"/>');
		const { controller, store, project, reports, prompts, mediaReads } = await openWithSelection(context, platform, xml, stereo);
		assert.equal(prompts, 0);
		assert.equal(mediaReads, 0);
		assert.equal(project.clips.length, 1);
		assert.ok(project.sources.some(isOfflineInterchangeAudioSource));
		assert.deepEqual(reports.filter(code => code === 'sesx.channel-map-omitted'), ['sesx.channel-map-omitted']);
		assert.ok(!reports.includes('sesx.media-missing'));
		const clip = project.clips[0]!;
		const writes = context.mock.method(store, 'beginSourceWrite');
		const companion = new File([Uint8Array.from(encodeWav(stereo, { sampleRate, float: true }))], 'Stereo.wav', { type: 'audio/wav' });
		await assert.rejects(controller.actions.projectBin.prepareReplacement(clip.id, companion, 'unbound-timeline-audio'), /clip could not be found/iu);
		assert.equal(writes.mock.callCount(), 0);
		assert.equal(unboundTimelineAudioSource(project, clip.id), null);
		assert.deepEqual(project.sources[0]?.opaqueExtensions['soundscaper.interchange'], {
			format: 'sesx', mediaId: 'recording', path: 'Stereo.wav', offline: true, channelMapStatus: 'invalid',
		});
	});

	test(`stock ${platform} Audition Open can replace a full-length source missing an authored channel`, async context => {
		const replacement = wide.map(channel => channel.slice(0, frames - 100));
		const { project, store, reports, prompts } = await openWithSelection(context, platform, audition([[1], [3, 1]]), stereo, replacement);
		assert.equal(prompts, 1);
		assert.equal(project.clips.length, 2);
		assert.deepEqual(reports.filter(code => code === 'sesx.channel-map-omitted' || code === 'sesx.media-unsupported'), []);
		for (const [index, layout] of [[1], [3, 1]].entries()) {
			const clip = project.clips[index];
			assert.ok(clip?.kind === 'audio');
			const source = project.sources.find(source => source.id === clip.sourceId);
			assert.ok(source?.kind === 'audio');
			assert.deepEqual(await readCustodyPcm(store, source), layout.map(channel => replacement[channel]));
		}
	});
}

test('fresh implicit Audition maps relink, while historical ambiguous offline archives retain their cuts', async context => {
	const archive = createSoundscaperScapeNativeRuntime();
	const native = createNodeWebAudioEngineFactory(context);
	const { controller, store } = await controllerSession(context, { scapeProjectRuntime: archive, engine: native.createEngine(), engineFactory: native.createEngine });
	const xml = audition([[0, 1]]).replace(/<channelMap>.*?<\/channelMap>/su, '');
	await openWorkspaceProjectFile(controller, new File([xml], 'Selection.sesx'), () => assert.fail('Unexpected Scape open.'), undefined, undefined,
		{ requestBrowserMedia: async () => ({ kind: 'offline' }) });
	const project = clipboardProject(controller.project);
	const [clip] = project.clips;
	const [source] = project.sources;
	assert.ok(clip && source && isOfflineInterchangeAudioSource(source));
	const legacyMarker = { format: 'sesx', mediaId: 'recording', path: 'Stereo.wav', offline: true };
	assert.deepEqual(source.opaqueExtensions['soundscaper.interchange'], { ...legacyMarker, channelMapStatus: 'implicit' });
	assert.equal(unboundTimelineAudioSource(project, clip.id)?.id, source.id);
	assert.equal(selectAudioEditorEditBlock(controller.getSnapshot()).reason, null);
	const companion = new File([Uint8Array.from(encodeWav(stereo, { sampleRate, float: true }))], 'Stereo.wav', { type: 'audio/wav' });
	const stage = await controller.actions.projectBin.prepareReplacement(clip.id, companion, 'unbound-timeline-audio');
	assert.ok(stage && !stage.requiresChoice);
	assert.equal(controller.actions.projectBin.applyReplacement(stage.token), clip.id);
	const restored = clipboardProject(controller.project);
	const [rebound] = restored.clips;
	assert.ok(rebound?.kind === 'audio' && clip.kind === 'audio');
	assert.equal(rebound.timelineStartFrame, clip.timelineStartFrame);
	assert.equal(rebound.sourceStartFrame, clip.sourceStartFrame);
	const confirmed = restored.sources.find(source => source.id === rebound.sourceId);
	assert.ok(confirmed?.kind === 'audio');
	assert.deepEqual(await readCustodyPcm(store, confirmed), stereo);
	const legacy = { ...project, sources: [{ ...source, opaqueExtensions: { ...source.opaqueExtensions, 'soundscaper.interchange': legacyMarker } }] };
	const saved = await archive.exportScapeProject(legacy, store);
	assert.ok(saved.blob);
	const recipient = await controllerSession(context, { scapeProjectRuntime: archive });
	await openWorkspaceProjectFile(recipient.controller, new File([saved.blob], 'Older.sscape'),
		file => recipient.controller.actions.project.openScapeFile(file, () => assert.fail('Unexpected collision.')));
	const reopened = clipboardProject(recipient.controller.project);
	assert.deepEqual(reopened.clips, project.clips);
	assert.deepEqual(reopened.sources[0]?.opaqueExtensions['soundscaper.interchange'], legacyMarker);
	assert.equal(await recipient.store.getSourceMetadata(source.storageKey), null);
	await assert.rejects(recipient.controller.actions.projectBin.prepareReplacement(clip.id, companion, 'unbound-timeline-audio'), /clip could not be found/iu);
});

test('stock browser Audition Open retains staged PCM with an unavailable selector and no alternate chooser', async context => {
	const { controller, store } = await controllerSession(context, { adaptAudacityProject: importSoundscaperAudacityProject });
	const xml = audition([[1], [3, 1]]);
	const wave = Uint8Array.from(encodeWav(stereo, { sampleRate, float: true }));
	await openWorkspaceProjectFile(controller, new File([xml], 'Selection.sesx'), () => assert.fail('Unexpected Scape open.'), undefined, undefined, {
		mediaFiles: [new File([wave], 'Stereo.wav', { type: 'audio/wav' })],
	});
	const { sources } = clipboardProject(controller.project);
	assert.equal(sources.length, 2);
	assert.ok(sources[0]?.kind === 'audio');
	assert.deepEqual(await readCustodyPcm(store, sources[0]), [stereo[1]]);
	assert.ok(sources[1] && isOfflineInterchangeAudioSource(sources[1]));
	assert.ok(reportCodes(controller.getSnapshot().deliveryReport).includes('sesx.channel-map-omitted'));
});

test('stock browser Audition Open keeps same-name media claims when one map is malformed', async context => {
	const xml = audition([[1], [0, 1]])
		.replace('fileID="recording" name="Cut 1"', 'fileID="other" name="Cut 1"')
		.replace('<channel index="1" sourceIndex="1"/>', '<channel index="0" sourceIndex="1"/>')
		.replace('relativePath="Stereo.wav"/>', 'relativePath="First/Stereo.wav"/><file id="other" relativePath="Second/Stereo.wav"/>');
	const { project, reports, prompts, mediaReads } = await openWithSelection(context, 'browser', xml, stereo);
	assert.equal(prompts, 1);
	assert.equal(mediaReads, 0);
	assert.equal(project.sources.filter(isOfflineInterchangeAudioSource).length, 2);
	assert.ok(reports.includes('sesx.media-ambiguous'));
	assert.ok(reports.includes('sesx.channel-map-omitted'));
});

async function openWithSelection(context: TestContext, platform: 'browser' | 'desktop', xml: string,
	initial: Float32Array[], alternate?: Float32Array[]) {
	const wav = (channels: Float32Array[]) => Uint8Array.from(encodeWav(channels, { sampleRate, float: true }));
	const companion = new File([wav(initial)], 'Stereo.wav', { type: 'audio/wav' });
	const replacement = alternate ? new File([wav(alternate)], 'Stereo.wav', { type: 'audio/wav' }) : null;
	const hardware = platform === 'desktop' ? await sesxDesktopHardwareFixture(xml, wav(initial), {
		selectedMediaFolder: alternate ? 'Complete' : null,
		extraFiles: alternate ? [{ path: 'Complete/Stereo.wav', bytes: wav(alternate) }] : [],
	}) : null;
	if (hardware) context.after(hardware.close);
	const { controller, store } = await controllerSession(context, {
		adaptAudacityProject: importSoundscaperAudacityProject,
		...(hardware ? { fileService: hardware.fileService } : {}),
	});
	let prompts = 0;
	let mediaReads: number;
	if (hardware) {
		const descriptors = await hardware.fileService.chooseFiles({ purpose: 'project', multiple: false });
		await hardware.fileService.withReadDescriptors(descriptors, {}, async (files: readonly File[]) => {
			assert.ok(files[0]); await openWorkspaceProjectFile(controller, files[0], () => assert.fail('Unexpected Scape open.'));
		});
		prompts = hardware.mediaFolderPrompts();
		mediaReads = hardware.requests.filter(({ url }) => url.endsWith('/Stereo.wav')).length;
	} else {
		const slices = context.mock.method(companion, 'slice');
		await openWorkspaceProjectFile(controller, new File([xml], 'Selection.sesx'), () => assert.fail('Unexpected Scape open.'), undefined, undefined, {
			mediaFiles: [companion], requestBrowserMedia: async ({ missingNames }) => {
				prompts += 1;
				assert.deepEqual(missingNames, ['Stereo.wav']);
				return replacement ? { kind: 'files', files: [replacement] } : { kind: 'offline' };
			},
		});
		mediaReads = slices.mock.callCount();
	}
	return { controller, project: clipboardProject(controller.project), store, prompts, mediaReads,
		reports: reportCodes(controller.getSnapshot().deliveryReport) };
}
