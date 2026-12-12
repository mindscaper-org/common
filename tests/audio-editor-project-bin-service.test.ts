import assert from 'node:assert/strict';
import test from 'node:test';

import {
	clipFixture,
	createHarness,
	createPreviewEngine,
	projectFixture,
} from './helpers/project-bin-service-harness.ts';

function deferred() {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((complete) => { resolve = complete; });
	return { promise, resolve };
}

test('project-bin operations preserve grouped moves and prepare atomic A/V placement IDs', async () => {
	const timelineProject = projectFixture({
		clips: [
			clipFixture({ id: 'first', groupId: 'group' }),
			clipFixture({ id: 'second', groupId: 'group', timelineStartFrame: 2_000 }),
		],
		selectionClipIds: ['first'],
	});
	const move = createHarness(timelineProject);
	assert.deepEqual(move.service.moveClipsToProjectBin('first'), ['first', 'second']);
	assert.deepEqual(move.commits, [{
		command: { type: 'project-bin/move-from-timeline', clipIds: ['first', 'second'] },
		selection: { selectClipId: null },
	}]);

	const audio = clipFixture({ id: 'bin-audio', sourceId: 'audio', binItemId: 'media' });
	const video = clipFixture({
		id: 'bin-video',
		sourceId: 'video',
		kind: 'video',
		binItemId: 'media',
		videoEffects: [{ id: 'effect' }],
	});
	let positionFrames = 17;
	const placement = createHarness(projectFixture({
		clips: [],
		projectBinClips: [video, audio],
		sources: [
			{ id: 'audio', kind: 'audio', sampleRate: 48_000, frameCount: 8_000, channelCount: 2 },
			{ id: 'video', kind: 'video', sampleRate: 48_000, frameCount: 8_000 },
		],
	}), { getPositionFrames: () => positionFrames });
	positionFrames = 42;
	const placedId = await placement.service.placeProjectBinClip('bin-video');
	assert.match(placedId ?? '', /^clip-/);
	const placementCommit = placement.commits[0];
	assert.equal(placementCommit?.command.type, 'batch');
	if (placementCommit?.command.type !== 'batch') assert.fail('Expected an atomic placement batch.');
	assert.deepEqual(placementCommit.command.commands.map((command) => command.type), [
		'track/add', 'track/add', 'project-bin/place',
	]);
	const placeCommand = placementCommit.command.commands[2];
	assert.equal(placeCommand?.type, 'project-bin/place');
	if (placeCommand?.type !== 'project-bin/place') assert.fail('Expected a project-bin placement command.');
	assert.equal(placeCommand.timelineStartFrame, 42);
	assert.equal(placeCommand.placements?.length, 2);
	assert.match(placeCommand.avLinkId ?? '', /^av-link-/);
	assert.match(String(placeCommand.placements?.[0]?.videoEffectIds), /video-effect-/);
	assert.equal(placementCommit.selection?.selectClipId, placedId);
});

test('project-bin metadata and instance actions use one semantic source inventory', () => {
	const binClip = clipFixture({ id: 'bin', sourceId: 'shared', binItemId: 'item' });
	const first = clipFixture({ id: 'first', sourceId: 'shared', groupId: 'group' });
	const companion = clipFixture({ id: 'companion', sourceId: 'other', groupId: 'group' });
	const harness = createHarness(projectFixture({
		clips: [first, companion],
		projectBinClips: [binClip],
		sources: [
			{ id: 'shared', kind: 'audio', sampleRate: 48_000, frameCount: 8_000, channelCount: 1 },
			{ id: 'other', kind: 'audio', sampleRate: 48_000, frameCount: 8_000, channelCount: 1 },
		],
	}));

	assert.equal(harness.service.renameProjectBinClip('bin', '  Reusable  '), 'Reusable');
	assert.throws(() => harness.service.renameProjectBinClip('bin', '  '), TypeError);
	assert.equal(harness.service.setProjectBinClipColor('bin', 'green'), 'green');
	assert.throws(() => harness.service.setProjectBinClipColor('bin', 'orange'), RangeError);
	assert.equal(harness.service.projectBinInstanceCount('bin'), 1);
	assert.deepEqual(harness.service.selectProjectBinInstances('bin'), ['first', 'companion']);
	assert.equal(harness.selectedClipId, 'first');
	assert.equal(harness.selectedTrackId, 'track');
	assert.deepEqual(harness.selectionCommands[0]?.clipIds, ['first', 'companion']);
	assert.deepEqual(harness.service.removeProjectBinSource('bin'), ['first']);
	assert.equal(harness.service.removeProjectBinClip('bin'), 'bin');
	assert.throws(() => harness.service.removeProjectBinClip('missing'), /Audio clip not found/);

	const blocked = createHarness(harness.project, { editingBlocked: () => true });
	assert.equal(blocked.service.moveClipsToProjectBin('first'), null);
	assert.equal(blocked.service.placeProjectBinClip('bin'), null);
	assert.equal(blocked.service.renameProjectBinClip('bin', 'Name'), null);
	assert.equal(blocked.service.removeProjectBinClip('bin'), null);
	assert.equal(blocked.service.setProjectBinClipColor('bin', 'green'), null);
	assert.equal(blocked.service.removeProjectBinSource('bin'), null);
});

test('selecting many Project Bin instances reads each owning track once in selection order', () => {
	let trackReads = 0;
	const instances = Array.from({ length: 240 }, (_, index) => clipFixture({
		id: `instance-${index}`, sourceId: 'original', timelineStartFrame: index * 1_100,
	}));
	const idsForTrack = [instances.filter((_, index) => index % 2 !== 0), instances.filter((_, index) => index % 2 === 0)];
	const tracks = idsForTrack.map((placements, index) => ({
		id: `track-${index}`, type: 'audio' as const, name: `Track ${index}`,
		get clipIds() { trackReads += 1; return placements.map(({ id }) => id); },
	}));
	const base = projectFixture({ clips: instances, projectBinClips: [clipFixture({ id: 'bin', sourceId: 'original', binItemId: 'item' })] });
	const harness = createHarness({ ...base, tracks });
	assert.deepEqual(harness.service.selectProjectBinInstances('bin'), instances.map(({ id }) => id));
	assert.equal(harness.selectedTrackId, 'track-1');
	assert.deepEqual(harness.selectionCommands[0]?.trackIds, ['track-1', 'track-0']);
	assert.equal(trackReads, 2);
});

test('replacement staging restores the active document and applies compatible media atomically', async () => {
	const originalClip = clipFixture({
		id: 'bin',
		sourceId: 'old-source',
		binItemId: 'bin-item',
		sourceDurationFrames: 800,
		durationFrames: 800,
	});
	const timelineClip = clipFixture({
		id: 'instance',
		sourceId: 'old-source',
		sourceDurationFrames: 800,
		durationFrames: 800,
	});
	const base = projectFixture({
		clips: [timelineClip],
		projectBinClips: [originalClip],
		sources: [{
			id: 'old-source', kind: 'audio', sampleRate: 48_000, frameCount: 1_000, channelCount: 1,
		}],
	});
	const imported = projectFixture({
		id: base.id,
		clips: base.clips,
		projectBinClips: [clipFixture({
			id: 'imported-bin', sourceId: 'new-source', binItemId: 'imported-item',
		})],
		sources: [...base.sources, {
			id: 'new-source', kind: 'audio', sampleRate: 48_000, frameCount: 400, channelCount: 1,
		}],
	});
	const harnessRef: { current?: ReturnType<typeof createHarness> } = {};
	const protectedSourceIds = new Set<string>();
	const protectedDuringRestore: string[][] = [];
	const harness = createHarness(base, {
		protectedSourceIds,
		projectChanged: () => { protectedDuringRestore.push([...protectedSourceIds]); },
		importProjectBinFile: async () => {
			harnessRef.current?.replaceImportedDocument(imported);
			return { clipId: 'imported-bin' };
		},
	});
	harnessRef.current = harness;

	const prepared = await harness.service.prepareProjectBinReplacement('bin', { name: 'short.wav' });
	assert.equal(harness.project, base);
	assert.equal(harness.importing, false);
	assert.equal(harness.restoreCount, 1);
	assert.deepEqual(protectedDuringRestore, [['new-source']]);
	assert.deepEqual([...protectedSourceIds], ['new-source']);
	assert.deepEqual(prepared?.shortenedClipIds, ['instance', 'bin']);
	assert.equal(prepared?.requiresChoice, true);
	assert.equal(harness.service.applyProjectBinReplacement(prepared?.token ?? ''), 'bin');
	const applied = harness.commits.at(-1)?.command;
	assert.equal(applied?.type, 'batch');
	if (applied?.type !== 'batch') assert.fail('Expected an atomic replacement batch.');
	assert.deepEqual(applied.commands.map((command) => command.type), [
		'source/add', 'project-bin/replace-media',
	]);
	assert.deepEqual([...protectedSourceIds], []);
});

test('replacement shortfall reuses its source pair across many timeline instances', async () => {
	let unrelatedSourceReads = 0;
	const unrelatedSources = Array.from({ length: 1_200 }, (_, index) => ({
		get id() { unrelatedSourceReads += 1; return `unrelated-${index}`; },
		kind: 'audio' as const, sampleRate: 48_000, frameCount: 1_000,
	}));
	const instances = Array.from({ length: 120 }, (_, index) => clipFixture({
		id: `instance-${index}`, sourceId: 'original', timelineStartFrame: index * 1_100,
	}));
	const base = projectFixture({
		clips: instances, projectBinClips: [clipFixture({ id: 'bin', sourceId: 'original', binItemId: 'item' })],
		sources: [...unrelatedSources, { id: 'original', kind: 'audio', sampleRate: 48_000, frameCount: 1_000 }],
	});
	const imported = projectFixture({
		id: base.id,
		clips: base.clips,
		projectBinClips: [...(base.projectBin?.clips ?? []), clipFixture({ id: 'candidate', sourceId: 'shorter', binItemId: 'new' })],
		sources: [...base.sources, { id: 'shorter', kind: 'audio', sampleRate: 48_000, frameCount: 500 }],
	});
	const harness = createHarness(base, {
		importProjectBinFile: async () => { harness.replaceImportedDocument(imported); return { clipId: 'candidate' }; },
	});
	const prepared = await harness.service.prepareProjectBinReplacement('bin', { name: 'shorter.wav' });
	assert.ok(prepared);
	assert.equal(prepared.requiresChoice, true);
	assert.deepEqual(prepared.shortenedClipIds, [...instances.map(({ id }) => id), 'bin']);
	assert.equal(unrelatedSourceReads, 2 * unrelatedSources.length);
	await harness.service.cancelProjectBinReplacement(prepared.token);
});

test('a late publication error keeps the replacement data adopted by the document', async () => {
	const target = clipFixture({ id: 'bin', sourceId: 'original', binItemId: 'item' });
	const base = projectFixture({ projectBinClips: [target] });
	const candidate = clipFixture({ id: 'candidate', sourceId: 'replacement', binItemId: 'new' });
	const imported = projectFixture({ id: base.id, projectBinClips: [target, candidate] });
	const applied = { ...imported, projectBin: { clips: [{ ...target, sourceId: 'replacement' }] } };
	const publicationFailure = new Error('The publication listener failed after committing.');
	const protectedSourceIds = new Set<string>();
	const harness = createHarness(base, {
		protectedSourceIds,
		importProjectBinFile: async () => { harness.replaceImportedDocument(imported); return { clipId: candidate.id }; },
		commit: () => { harness.replaceImportedDocument(applied); throw publicationFailure; },
	});

	const staged = await harness.service.prepareProjectBinReplacement('bin', { name: 'replacement.wav' });
	assert.ok(staged);
	assert.throws(() => harness.service.applyProjectBinReplacement(staged.token), publicationFailure);
	await harness.service.cancelAllProjectBinReplacements();
	assert.equal(harness.project, applied);
	assert.deepEqual(harness.deletedSources, []);
	assert.equal(protectedSourceIds.size, 0);
	assert.equal(await harness.service.cancelProjectBinReplacement(staged.token), false);
});

test('late replacement completion cannot restore or publish into a switched project', async () => {
	let resolveImport!: (result: { clipId: string }) => void;
	const imported = new Promise<{ clipId: string }>((resolve) => { resolveImport = resolve; });
	const base = projectFixture({
		projectBinClips: [clipFixture({ id: 'bin', binItemId: 'item' })],
	});
	const harness = createHarness(base, {
		importProjectBinFile: async () => imported,
	});
	const pending = harness.service.prepareProjectBinReplacement('bin', { name: 'late.wav' });
	await Promise.resolve();
	const publicationsBeforeSwitch = harness.publishCount;
	const switched = projectFixture({ id: 'other-project', projectBinClips: [] });
	harness.switchProject(switched);
	resolveImport({ clipId: 'imported-bin' });

	await assert.rejects(pending, { name: 'AbortError', code: 'PROJECT_CHANGED' });
	assert.equal(harness.project, switched);
	assert.equal(harness.restoreCount, 0);
	assert.equal(harness.publishCount, publicationsBeforeSwitch);
	assert.equal(harness.importing, false);
});

test('replacement cancellation removes staged audio/video assets and rejects stale application', async () => {
	const target = clipFixture({ id: 'bin', sourceId: 'old', binItemId: 'item' });
	const base = projectFixture({
		projectBinClips: [target],
		sources: [{ id: 'old', kind: 'audio', sampleRate: 48_000, frameCount: 1_000, channelCount: 1 }],
	});
	const importedAudio = projectFixture({
		id: base.id,
		projectBinClips: [clipFixture({ id: 'new-bin', sourceId: 'new', binItemId: 'new-item' })],
		sources: [{ id: 'new', kind: 'audio', sampleRate: 48_000, frameCount: 1_000, channelCount: 1 }],
	});
	const audioRef: { current?: ReturnType<typeof createHarness> } = {};
	const audioHarness = createHarness(base, {
		importProjectBinFile: async () => {
			audioRef.current?.replaceImportedDocument(importedAudio);
			return { clipId: 'new-bin' };
		},
	});
	audioRef.current = audioHarness;
	const prepared = await audioHarness.service.prepareProjectBinReplacement('bin', { name: 'new.wav' });
	assert.equal(await audioHarness.service.cancelProjectBinReplacement(prepared?.token ?? ''), true);
	assert.deepEqual(audioHarness.deletedSources, ['new']);
	assert.equal(await audioHarness.service.cancelProjectBinReplacement(prepared?.token ?? ''), false);

	const staleRef: { current?: ReturnType<typeof createHarness> } = {};
	const staleHarness = createHarness(base, {
		importProjectBinFile: async () => {
			staleRef.current?.replaceImportedDocument(importedAudio);
			return { clipId: 'new-bin' };
		},
	});
	staleRef.current = staleHarness;
	const stale = await staleHarness.service.prepareProjectBinReplacement('bin', { name: 'new.wav' });
	staleHarness.switchProject(projectFixture({ id: 'different' }));
	assert.throws(
		() => staleHarness.service.applyProjectBinReplacement(stale?.token ?? ''),
		/project changed/,
	);
	await Promise.resolve();
	await Promise.resolve();
	assert.deepEqual(staleHarness.deletedSources, ['new']);

	const importedVideo = projectFixture({
		id: base.id,
		projectBinClips: [clipFixture({
			id: 'video-bin', sourceId: 'video', kind: 'video', binItemId: 'video-item',
		})],
		sources: [{ id: 'video', kind: 'video', sampleRate: 48_000, frameCount: 1_000 }],
	});
	const revokeStarted = deferred();
	const revokeGate = deferred();
	const videoRef: { current?: ReturnType<typeof createHarness> } = {};
	const videoHarness = createHarness(base, {
		importProjectBinFile: async () => {
			videoRef.current?.replaceImportedDocument(importedVideo);
			return { clipId: 'video-bin' };
		},
		async revokeVideoVisual() {
			revokeStarted.resolve();
			await revokeGate.promise;
		},
	});
	videoRef.current = videoHarness;
	const rejected = assert.rejects(
		videoHarness.service.prepareProjectBinReplacement('bin', { name: 'video.mp4' }),
		/Replacement incompatible/,
	);
	await revokeStarted.promise;
	assert.deepEqual(videoHarness.deletedMedia, []);
	revokeGate.resolve();
	await rejected;
	assert.deepEqual(videoHarness.deletedMedia, ['video']);
});

test('replacement cancellation drains its staged chunk provider before deleting source storage', { timeout: 1_000 }, async () => {
	const target = clipFixture({ id: 'bin', sourceId: 'old', binItemId: 'item' });
	const base = projectFixture({
		projectBinClips: [target],
		sources: [{ id: 'old', kind: 'audio', sampleRate: 48_000, frameCount: 1_000, channelCount: 1 }],
	});
	const imported = projectFixture({
		id: base.id,
		projectBinClips: [clipFixture({ id: 'new-bin', sourceId: 'new', binItemId: 'new-item' })],
		sources: [{ id: 'new', kind: 'audio', sampleRate: 48_000, frameCount: 1_000, channelCount: 1 }],
	});
	const drainStarted = deferred();
	const drainGate = deferred();
	const events: string[] = [];
	const providers = Object.assign(new Map<string, unknown>([['new', {}]]), {
		async drain() {
			events.push('drain-providers:start');
			drainStarted.resolve();
			await drainGate.promise;
			events.push('drain-providers:done');
		},
	});
	const harnessRef: { current?: ReturnType<typeof createHarness> } = {};
	const harness = createHarness(base, {
		sourceChunkProviders: providers,
		retireSourceChunkProvider: async (sourceId) => {
			providers.delete(sourceId);
			events.push('publish-engine-providers');
			await providers.drain();
		},
		importProjectBinFile: async () => {
			harnessRef.current?.replaceImportedDocument(imported);
			return { clipId: 'new-bin' };
		},
	});
	harnessRef.current = harness;
	const prepared = await harness.service.prepareProjectBinReplacement('bin', { name: 'new.wav' });
	const cancellation = harness.service.cancelProjectBinReplacement(prepared?.token ?? '');

	await drainStarted.promise;
	assert.equal(providers.has('new'), false);
	assert.deepEqual(events, ['publish-engine-providers', 'drain-providers:start']);
	assert.deepEqual(harness.deletedSources, []);
	drainGate.resolve();
	assert.equal(await cancellation, true);
	assert.deepEqual(events, [
		'publish-engine-providers', 'drain-providers:start', 'drain-providers:done',
	]);
	assert.deepEqual(harness.deletedSources, ['new']);
});

test('replacement cancellation continues cleanup when runtime retirement fails', async () => {
	const target = clipFixture({
		id: 'video-bin', sourceId: 'old-video', kind: 'video', binItemId: 'video-item',
		sequenceId: 'main', sequenceStartFrame: 0, sequenceFrameCount: 1, sourceInFrame: 0, sourceFrameCount: 1_000,
	});
	const base = { ...projectFixture({
		projectBinClips: [target],
		sources: [{ id: 'old-video', kind: 'video', sampleRate: 48_000, frameCount: 2_000_000, sourceFrameCount: 1_000, frameRate: { num: 24, den: 1 } }],
	}), primarySequenceId: 'main', sequences: [{ id: 'main', rate: { num: 24, den: 1 } }] };
	const imported = projectFixture({
		id: base.id,
		projectBinClips: [clipFixture({
			id: 'new-video-bin', sourceId: 'new-video', kind: 'video', binItemId: 'new-item',
		})],
		sources: [{ id: 'new-video', kind: 'video', sampleRate: 48_000, frameCount: 2_000_000, sourceFrameCount: 1_000, frameRate: { num: 24, den: 1 } }],
	});
	const events: string[] = [];
	const harnessRef: { current?: ReturnType<typeof createHarness> } = {};
	const harness = createHarness(base, {
		importProjectBinFile: async () => {
			harnessRef.current?.replaceImportedDocument(imported);
			return { clipId: 'new-video-bin' };
		},
		revokeVideoVisual: () => {
			events.push('revoke');
			throw new Error('visual teardown failed');
		},
		retireSourceChunkProvider: () => {
			events.push('retire');
			throw new Error('provider teardown failed');
		},
	});
	harnessRef.current = harness;
	const prepared = await harness.service.prepareProjectBinReplacement(
		'video-bin', { name: 'replacement.mp4' },
	);

	assert.equal(await harness.service.cancelProjectBinReplacement(prepared?.token ?? ''), true);
	assert.deepEqual(events, ['revoke', 'retire']);
	assert.deepEqual(harness.deletedMedia, ['new-video']);
});

test('video and resumed audio previews follow explicit pause, resume, stop, and engine-state policies', async () => {
	const video = clipFixture({ id: 'video-bin', sourceId: 'video', kind: 'video', binItemId: 'video-item' });
	const videoHarness = createHarness(projectFixture({
		projectBinClips: [video],
		sources: [{ id: 'video', kind: 'video', sampleRate: 48_000, frameCount: 1_000 }],
	}), {
		playbackState: 'playing',
		visualMediaUrl: 'blob:video',
	});
	const { videoPlaybackSession, ...videoPreview } = await videoHarness.service.playPauseProjectBinClip('video-bin');
	assert.deepEqual(videoPreview, {
		clipId: 'video-bin',
		binItemId: 'video-item',
		state: 'playing',
		kind: 'video',
		mediaUrl: 'blob:video',
	});
	assert.ok(videoPlaybackSession);
	assert.ok(Object.isFrozen(videoPlaybackSession));
	assert.equal(videoHarness.playbackStopCount, 1);
	const pausedVideo = await videoHarness.service.playPauseProjectBinClip('video-bin');
	assert.equal(pausedVideo.state, 'paused');
	assert.equal(pausedVideo.videoPlaybackSession, videoPlaybackSession);
	const resumedVideo = await videoHarness.service.playPauseProjectBinClip('video-bin');
	assert.equal(resumedVideo.state, 'playing');
	assert.equal(resumedVideo.videoPlaybackSession, videoPlaybackSession);
	assert.equal(await videoHarness.service.stopProjectBinPreview(), true);
	assert.equal(await videoHarness.service.stopProjectBinPreview(), false);

	const audioEngine = createPreviewEngine(Promise.resolve());
	const audioHarness = createHarness(projectFixture({
		projectBinClips: [clipFixture({ id: 'audio-bin', sourceId: 'audio', binItemId: 'audio-item' })],
	}), { previewEngine: audioEngine });
	await audioHarness.service.playPauseProjectBinClip('audio-bin');
	assert.equal((await audioHarness.service.playPauseProjectBinClip('audio-bin')).state, 'paused');
	assert.equal(audioEngine.pauseCalls, 1);
	assert.equal((await audioHarness.service.playPauseProjectBinClip('audio-bin')).state, 'playing');
	audioEngine.emit('paused');
	assert.equal(audioHarness.preview?.state, 'paused');
	audioEngine.emit('stopped');
	assert.equal(audioHarness.preview?.state, 'stopped');
	audioEngine.emit('playing');
	assert.equal(audioHarness.preview?.state, 'stopped');
	await audioHarness.service.dispose();
	assert.equal(audioEngine.disposeCalls, 1);

	const missing = createHarness(projectFixture({
		projectBinClips: [clipFixture({ id: 'missing-bin', sourceId: 'missing' })],
	}));
	missing.missingSourceIds.add('missing');
	await assert.rejects(missing.service.playPauseProjectBinClip('missing-bin'), /Local sources missing/);
	await assert.rejects(missing.service.playPauseProjectBinClip('unknown'), /Audio clip not found/);
});

for (const missingKind of ['video', 'audio'] as const) {
	test(`an unavailable ${missingKind} preview leaves the current audition playing`, async () => {
		const current = clipFixture({ id: 'existing', sourceId: 'live', binItemId: 'live-item' });
		const unavailable = clipFixture({
			id: 'unavailable', sourceId: 'missing', kind: missingKind, binItemId: 'missing-item',
		});
		const harness = createHarness(projectFixture({ projectBinClips: [current, unavailable] }));
		await harness.service.playPauseProjectBinClip(current.id);
		const previous = harness.preview;
		const stoppingBeforeRefusal = harness.playbackStopCount;
		harness.missingSourceIds.add('missing');

		await assert.rejects(harness.service.playPauseProjectBinClip(unavailable.id), /Local sources missing/);
		assert.equal(harness.preview, previous);
		assert.equal(harness.preview?.state, 'playing');
		assert.equal(harness.playbackStopCount, stoppingBeforeRefusal);
	});
}

test('preview playback rejects late completion after disposal without a late publication', async () => {
	let resolvePlay!: () => void;
	const play = new Promise<void>((resolve) => { resolvePlay = resolve; });
	const previewEngine = createPreviewEngine(play);
	const project = projectFixture({
		projectBinClips: [clipFixture({ id: 'preview', sourceId: 'source', binItemId: 'preview-item' })],
	});
	const harness = createHarness(project, { previewEngine });
	const pending = harness.service.playPauseProjectBinClip('preview');
	await Promise.resolve();
	assert.equal(harness.preview?.state, 'playing');
	const publishedBeforeDisposal = harness.publishCount;
	harness.lifetime.beginDisposal();
	resolvePlay();

	await assert.rejects(pending, { code: 'DISPOSED' });
	assert.equal(harness.publishCount, publishedBeforeDisposal);
	assert.equal(await harness.service.stopProjectBinPreview({ dispose: true }), true);
	assert.equal(harness.preview, null);
	assert.equal(previewEngine.disposeCalls, 1);
});

for (const disposalFails of [false, true]) {
	test(`preview disposal joins a failed stop, disposal failure=${disposalFails}`, async () => {
		const engine = createPreviewEngine(Promise.resolve());
		const harness = createHarness(projectFixture({
			projectBinClips: [clipFixture({ id: 'preview', binItemId: 'item' })],
		}), { previewEngine: engine });
		await harness.service.playPauseProjectBinClip('preview');
		const stopError = new Error('Preview stop failed.'), disposalError = new Error('Engine disposal failed.');
		const disposeEngine = engine.dispose;
		engine.stop = () => { throw stopError; };
		engine.dispose = async () => {
			await disposeEngine?.();
			if (disposalFails) throw disposalError;
		};
		const disposal = harness.service.stopProjectBinPreview({ dispose: true });
		await assert.rejects(disposal, (error: unknown) => disposalFails
			? error instanceof AggregateError && error.errors[0] === stopError && error.errors[1] === disposalError
			: error === stopError);
		assert.equal(engine.disposeCalls, 1);
		assert.equal(harness.preview, null);
	});
}

test('a retired preview engine cannot overwrite its replacement with a late state event', async () => {
	const firstEngine = createPreviewEngine(Promise.resolve()), secondEngine = createPreviewEngine(Promise.resolve());
	const engines = [firstEngine, secondEngine];
	const project = projectFixture({ projectBinClips: [
			clipFixture({ id: 'first-preview', sourceId: 'first-source', binItemId: 'first-item' }),
			clipFixture({ id: 'second-preview', sourceId: 'second-source', binItemId: 'second-item' }),
	] });
	const harness = createHarness(project, {
		createPreviewEngine: ({ onState }) => {
			const engine = engines.shift();
			assert.ok(engine);
			engine.setOnState(onState);
			return engine;
		},
	});
	await harness.service.playPauseProjectBinClip('first-preview');
	await harness.service.stopProjectBinPreview({ dispose: true });
	await harness.service.playPauseProjectBinClip('second-preview');
	firstEngine.emit('stopped');
	assert.equal(harness.preview?.clipId, 'second-preview');
	assert.equal(harness.preview?.state, 'playing');
	secondEngine.emit('paused');
	assert.equal(harness.preview?.state, 'paused');
});
