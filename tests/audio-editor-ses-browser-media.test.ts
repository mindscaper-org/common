/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { isOfflineInterchangeAudioSource } from '../src/common/editor/audio-media-kind.ts';
import { isDispositionReport } from '../src/common/editor/delivery-report.ts';
import { openWorkspaceProjectFile } from '../src/common/editor/ui/workspace/open-workspace-project-file.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { importSoundscaperAudacityProject } from '../src/soundscaper/editor-audacity-project-import.ts';
import { validateSoundscaperProject, type SoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { deferred } from './helpers/async-test-control.ts';
import { createSesFixture } from './helpers/ses-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

function session(paths: readonly (string | null)[]): File {
	const audio = paths.map((_, index) =>
		`<audioClip fileID="${index}" name="Cut ${index}" startPoint="${480 + index * 6}" endPoint="${486 + index * 6}" sourceInPoint="2" sourceOutPoint="8"/>`).join('');
	const files = paths.map((path, index) => path === null ? '' :
		`<file id="${index}" relativePath="${path}"/>`).join('');
	return new File([`<sesx><session sampleRate="48000" audioChannelType="stereo"><tracks><audioTrack>
${audio}</audioTrack></tracks></session><files>${files}</files></sesx>`], 'Session.sesx');
}

function recording(name: string, value: number, options: { relativePath?: string; frames?: number; sampleRate?: number } = {}): File {
	const bytes = Uint8Array.from(encodeWav([new Float32Array(options.frames ?? 12).fill(value)], {
		sampleRate: options.sampleRate ?? 48_000, float: true,
	}));
	const file = new File([bytes], name, { type: 'audio/wav' });
	if (options.relativePath) Object.defineProperty(file, 'webkitRelativePath', { value: options.relativePath });
	return file;
}

async function openController(context: TestContext) {
	const runtime = await controllerSession(context, { adaptAudacityProject: importSoundscaperAudacityProject });
	await runtime.controller.actions.project.flush();
	return runtime;
}

test('browser Audition open stages only the selected companion and retains authored edit geometry', async context => {
	const { controller, store } = await openController(context);
	const selected = recording('Voice.wav', .25);
	const unrelated = recording('Other.wav', .5);
	const requests: (readonly string[])[] = [];
	const result = await controller.actions.project.openSesx(session(['Media/Voice.wav']), {
		requestBrowserMedia: async ({ fileName, missingNames }) => {
			assert.equal(fileName, 'Session.sesx');
			requests.push(missingNames);
			return { kind: 'files', files: [unrelated, selected] };
		},
	});
	assert.deepEqual(requests, [['Voice.wav']]);
	assert.deepEqual(result?.companionFiles, [selected]);
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	assert.equal(project.sources.length, 1);
	const [clip] = project.clips;
	const [source] = project.sources;
	assert.ok(clip && source);
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames], [480, 6, 2, 6]);
	assert.equal(source.frameCount, 12);
	assert.deepEqual((await store.readSourceChunk(source.storageKey, 0))?.channels[0], new Float32Array(12).fill(.25));
});

test('browser legacy SES uses the selected audio for the authored Windows file reference', async context => {
	const { controller, store } = await openController(context);
	const bytes = Uint8Array.from(createSesFixture({ clips: [{ startFrame: 480, lengthFrames: 6, sourceInFrame: 2 }] }));
	const voice = recording('Voice.wav', -.5);
	await controller.actions.project.openSesx(new File([bytes], 'Legacy.ses'), { mediaFiles: [voice] });
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	assert.equal(project.title, 'Legacy');
	assert.equal(project.clips[0]?.sourceStartFrame, 2);
	const [source] = project.sources;
	assert.ok(source);
	assert.deepEqual((await store.readSourceChunk(source.storageKey, 0))?.channels[0], new Float32Array(12).fill(-.5));
});

test('browser legacy SES can open the authored range for a clip with no file table entry', async context => {
	const { controller, store } = await openController(context);
	const bytes = Uint8Array.from(createSesFixture({
		files: [], clips: [{ fileId: 2000, startFrame: 480, lengthFrames: 6, sourceInFrame: 2 }],
	}));
	await controller.actions.project.openSesx(new File([bytes], 'Partial.ses'), {
		mediaFiles: [recording('Voice.wav', .25)],
		requestBrowserMedia: async ({ missingNames }) => {
			assert.deepEqual(missingNames, ['Audio 2000']);
			return { kind: 'offline' };
		},
	});
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	const [clip] = project.clips;
	const [source] = project.sources;
	assert.ok(clip && source && isOfflineInterchangeAudioSource(source));
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames], [480, 6, 2, 6]);
	assert.equal(await store.getSourceMetadata(source.storageKey), null);
});

test('legacy SES File Open retains valid PCM and offline cut geometry around an unreadable media locator', async context => {
	const { controller, store } = await openController(context);
	const bytes = Uint8Array.from(createSesFixture({
		files: [{ id: 1000, path: 'Audio/Voice.wav' }, { id: 2000, path: 'Damaged\nName.wav' }],
		clips: [{ fileId: 1000, startFrame: 480, lengthFrames: 6, sourceInFrame: 2 },
			{ fileId: 2000, startFrame: 720, lengthFrames: 9, sourceInFrame: 3 }],
	}));
	const voice = recording('Voice.wav', .25);
	const lookalike = recording('Audio 2000', -.5);
	const requests: (readonly string[])[] = [];
	const result = await openWorkspaceProjectFile(controller, new File([bytes], 'Partial.ses'), () => assert.fail('Unexpected Scape open'),
		undefined, undefined, { mediaFiles: [voice, lookalike], requestBrowserMedia: async ({ missingNames }) => {
			requests.push(missingNames);
			return { kind: 'offline' };
		} });
	assert.deepEqual(requests, [['Audio 2000']]);
	assert.ok(result && typeof result === 'object' && 'companionFiles' in result && 'report' in result);
	assert.deepEqual(result.companionFiles, [voice]);
	assert.ok(isDispositionReport(result.report));
	assert.ok(result.report.items.some(item => 'code' in item && item.code === 'ses.media-locator-unavailable'));
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	assert.deepEqual(project.clips.map(({ timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames }) => (
		[timelineStartFrame, durationFrames, sourceStartFrame, sourceDurationFrames]
	)), [[480, 6, 2, 6], [720, 9, 3, 9]]);
	const online = project.sources.find(source => source.id === project.clips[0]?.sourceId);
	const offline = project.sources.find(source => source.id === project.clips[1]?.sourceId);
	assert.ok(online && offline);
	assert.deepEqual((await store.readSourceChunk(online.storageKey, 0))?.channels[0], new Float32Array(12).fill(.25));
	assert.deepEqual(offline.opaqueExtensions['soundscaper.interchange'], {
		format: 'ses', mediaId: '2000', path: null, offline: true, noAuthoredLocator: true,
	});
	assert.equal(await store.getSourceMetadata(offline.storageKey), null);
});

test('a selected folder resolves duplicate audio names through authored paths independent of pick order', async context => {
	const { controller, store } = await openController(context);
	const takeA = recording('Voice.wav', .25, { relativePath: 'Export/A/Voice.wav' });
	const takeB = recording('Voice.wav', -.5, { relativePath: 'Export/B/Voice.wav' });
	await controller.actions.project.openSesx(session(['A/Voice.wav', 'B/Voice.wav']), { mediaFiles: [takeB, takeA] });
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	for (const [index, value] of [.25, -.5].entries()) {
		const clip: SoundscaperProject['clips'][number] | undefined = project.clips[index];
		const source: SoundscaperProject['sources'][number] | undefined = project.sources.find(candidate => candidate.id === clip?.sourceId);
		assert.ok(source);
		assert.deepEqual((await store.readSourceChunk(source.storageKey, 0))?.channels[0], new Float32Array(12).fill(value));
	}
});

test('a partial selection takes a separate offline decision and preserves the missing edit range', async context => {
	const { controller, store } = await openController(context);
	const requests: (readonly string[])[] = [];
	await controller.actions.project.openSesx(session(['Voice.wav', 'Absent.wav', null]), {
		mediaFiles: [recording('Voice.wav', .25)],
		requestBrowserMedia: async ({ missingNames }) => {
			requests.push(missingNames);
			return { kind: 'offline' };
		},
	});
	assert.deepEqual(requests, [['Absent.wav', 'Cut 2']]);
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	for (const [index, position] of [486, 492].entries()) {
		const clip: SoundscaperProject['clips'][number] | undefined = project.clips[index + 1];
		assert.ok(clip);
		assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames], [position, 6, 2, 6]);
		const source: SoundscaperProject['sources'][number] | undefined = project.sources.find(candidate => candidate.id === clip.sourceId);
		assert.ok(source && isOfflineInterchangeAudioSource(source));
		assert.equal(await store.getSourceMetadata(source.storageKey), null);
	}
});

test('one loose same-named recording cannot claim two different authored folder paths', async context => {
	const { controller, store } = await openController(context);
	const selected = recording('Voice.wav', .25);
	const claimed: File[] = [];
	const writes = context.mock.method(store, 'beginSourceWrite');
	await controller.actions.project.openSesx(session(['A/Voice.wav', 'B/Voice.wav']), {
		mediaFiles: [selected],
		onCompanion: file => { claimed.push(file); },
		requestBrowserMedia: async ({ missingNames }) => {
			assert.deepEqual(missingNames, ['Voice.wav', 'Voice.wav']);
			return { kind: 'offline' };
		},
	});
	assert.deepEqual(claimed, [selected]);
	assert.equal(writes.mock.callCount(), 0);
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	assert.equal(project.sources.filter(isOfflineInterchangeAudioSource).length, 2);
});

test('a short, unreadable or incompatible file can be replaced during the same open operation', async context => {
	const { controller, store } = await openController(context);
	const short = recording('Voice.wav', .25, { frames: 6 });
	const unreadable = new File(['RIFF'], 'Voice.wav', { type: 'audio/wav' });
	const wrongRate = recording('Voice.wav', .5, { sampleRate: 44_100 });
	const complete = recording('Voice.wav', -.5);
	const retries = [unreadable, wrongRate, complete];
	let requests = 0;
	await controller.actions.project.openSesx(session(['Voice.wav']), {
		mediaFiles: [short],
		requestBrowserMedia: async ({ missingNames }) => {
			assert.deepEqual(missingNames, ['Voice.wav']);
			const next = retries[requests++];
			assert.ok(next);
			return { kind: 'files', files: [next] };
		},
	});
	assert.equal(requests, retries.length);
	const project: unknown = controller.project;
	assert.ok(validateSoundscaperProject(project));
	const [source] = project.sources;
	assert.ok(source);
	assert.equal(project.clips[0]?.sourceDurationFrames, 6);
	assert.deepEqual((await store.readSourceChunk(source.storageKey, 0))?.channels[0], new Float32Array(12).fill(-.5));
});

test('cancelling after a selected companion has staged rolls back PCM and keeps the prior project', async context => {
	const { controller, store } = await openController(context);
	const previous = controller.project;
	const writes = context.mock.method(store, 'beginSourceWrite');
	await assert.rejects(controller.actions.project.openSesx(session(['Voice.wav', 'Absent.wav']), {
		mediaFiles: [recording('Voice.wav', .25)],
		requestBrowserMedia: async ({ missingNames }) => {
			assert.deepEqual(missingNames, ['Absent.wav']);
			return { kind: 'cancel' };
		},
	}), { name: 'AbortError' });
	assert.equal(writes.mock.callCount(), 1);
	assert.equal(await store.getSourceMetadata(writes.mock.calls[0]!.arguments[0]), null);
	assert.deepEqual(controller.project, previous);
});

test('changing projects retires an outstanding browser media decision', async context => {
	const { controller } = await openController(context);
	const entered = deferred<void>();
	const choice = deferred<{ kind: 'offline' }>();
	const opening = controller.actions.project.openSesx(session(['Voice.wav']), {
		requestBrowserMedia: ({ signal }) => {
			assert.equal(signal.aborted, false);
			entered.resolve();
			return choice.promise;
		},
	});
	const retired = assert.rejects(opening, { name: 'AbortError' });
	await entered.promise;
	const activeId = await controller.actions.project.create({ title: 'Different project' });
	await retired;
	choice.resolve({ kind: 'offline' });
	assert.equal(controller.project?.id, activeId);
	assert.equal(controller.project?.title, 'Different project');
});
