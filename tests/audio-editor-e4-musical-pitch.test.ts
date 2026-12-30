/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { createClipTimePitchCacheService, type ClipTimePitchPreparationState } from '../src/common/editor/controller/source/clip-time-pitch-service.ts';
import { createOwnedStateAccess } from '../src/common/editor/controller/shared/owned-state.ts';
import { EditorProjectGeneration } from '../src/common/editor/controller/shared/lifecycle.ts';
import { createAudioEditorEngine } from '../src/common/editor/engine.js';
import { MockAudioBuffer, MockAudioContext } from './helpers/mock-audio-context.js';
import { processedSpectrogramPreparation } from '../src/common/editor/controller/source/internal/processed-spectrogram-pcm.ts';
import { clipTimePitchPlaybackProjection, resolveTimePitchPlaybackProject } from '../src/common/editor/clip-time-pitch-playback-projection.ts';
import { isRuntimeProjectProjection, resolveRuntimeClipProjection } from '../src/common/editor/runtime-clip-projection.ts';
import { deriveClipTimePitchCachePlan } from '../src/common/editor/clip-time-pitch-cache-plan.js';
import type { EngineProject } from '../src/common/editor/engine/types.ts';
import { renderClipNormalizationAudio } from '../src/common/editor/controller/clip-video/internal/clip-normalization-render.ts';
import { createClipSourcePreviewProject } from '../src/common/editor/controller/clip-video/internal/clip-source-preview-project.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';
import { createReadyEditorControllerLifetime } from './helpers/editor-controller-lifetime-fixture.ts';

function document(bpm: number, pitchCents = 1200) {
	const tempoMap = { mode: 'musical' as const, events: [{ id: 'tempo', beat: { num: 0, den: 1 }, bpm: { num: bpm, den: 1 } }] };
	const source = createAudioSource({ id: 'source', sampleRate: 48_000, frameCount: 48_000, channelCount: 1 });
	const clip = createAudioClip({ id: 'clip', sourceId: source.id, sourceStartFrame: 0, sourceDurationFrames: 48_000,
		anchor: 'musical', musicalStartBeat: 0, musicalExtent: 'beat', musicalDurationBeats: 2,
		pitchCents, speedRatio: 1, linkPitchAndTempo: false }, { projectSampleRate: 48_000, tempoMap });
	return createSoundscaperProject({ id: 'musical-pitch', tempoMap, sources: [source], clips: [clip],
		tracks: [createAudioTrack({ id: 'voice', clipIds: [clip.id] })] });
}

function cacheService(project: ReturnType<typeof document>) {
	const lifetime = createReadyEditorControllerLifetime();
	const generation = new EditorProjectGeneration(); generation.activate(project.id);
	const state: ClipTimePitchPreparationState = { playbackCacheAbort: null, playbackCacheGeneration: 0, playbackCacheRefreshAbort: null };
	const unavailable = () => { throw new Error('No PCM acquisition is needed for cache admission.'); };
	return createClipTimePitchCacheService({ lifetime, state: { recordingStarting: false, recorder: null },
		playbackCacheState: createOwnedStateAccess(state, state),
		cache: { prepareCommittedOutput: unavailable, resolveForPlayback: unavailable, loadCommittedChannels: unavailable },
		sourceResolver: null, sourceChunkProviders: new Map(), getProject: () => project,
		captureProject: id => generation.capture(id), assertProject: token => generation.assertCurrent(token),
		createBufferFromChannels: unavailable, createRenderEngine: unavailable, applyProjectToPlaybackEngine: unavailable,
		getPlaybackState: () => 'paused', handleError: unavailable });
}

for (const bpm of [60, 120, 240]) test(`musical ${bpm}bpm cache admission follows resolved programme duration`, () => {
	const project = document(bpm);
	const before = JSON.stringify(project);
	const [pair] = cacheService(project).projectTimePitchPairs(project);
	assert.ok(pair);
	assert.equal(pair.clip.speedRatio, bpm / 120);
	assert.equal(pair.clip.durationFrames, 48_000 * 120 / bpm);
	assert.equal(pair.clip.sourceDurationFrames, 48_000);
	assert.equal(JSON.stringify(project), before, 'cache coordinates cannot rewrite canonical clip speed or source extent');
});

test('a tempo change alone prepares independent stretch even when authored pitch and speed are neutral', () => {
	const project = document(240, 0);
	const [pair] = cacheService(project).projectTimePitchPairs(project);
	assert.ok(pair, 'beat extent requires a stretch cache rather than native pitch-changing rate');
	assert.equal(pair.clip.speedRatio, 2);
	assert.equal(cacheService(document(120, 0)).projectHasTimePitchClips(document(120, 0)), false);
});

test('engine source resolution uses the same effective musical rate as cache preparation', async context => {
	const project = document(240);
	const before = JSON.stringify(project);
	const device = new MockAudioContext();
	const rates: unknown[] = [];
	const engine = createAudioEditorEngine({ audioContextFactory: () => device as unknown as AudioContext,
		sourceResolver: (clip: Readonly<Record<string, unknown>>) => { rates.push(clip.speedRatio); return null; } });
	context.after(async () => { await engine.dispose(); });
	engine.loadProject(project, new Map([['source', new MockAudioBuffer(1, 48_000, 48_000) as unknown as AudioBuffer]]));
	await engine.play();
	assert.ok(rates.length > 0);
	assert.ok(rates.every(rate => rate === 2), 'prepared cache selection and scheduler must agree on the tempo-derived rate');
	assert.equal(JSON.stringify(project), before);
});

test('processed spectrogram preparation acquires the same tempo-derived cache', async () => {
	const project = document(240, 0), clip = project.clips[0], source = project.sources[0];
	const rates: unknown[] = [];
	const prepare = processedSpectrogramPreparation({ getProject: () => project, captureAuthority: () => () => {},
		cache: { async prepareCommittedOutput(actual) { rates.push(actual.speedRatio); return { cacheKey: 'musical', sampleRate: 48_000 }; } },
		open: () => ({ frameCount: 24_000, async readWindow(start, end) {
			return { startFrame: start, endFrame: end, channels: [new Float32Array(end - start)] };
		}, dispose() {} }) }, project, clip, source);
	assert.ok(prepare);
	const pcm = await prepare(new AbortController().signal);
	assert.deepEqual(rates, [2]);
	assert.equal(pcm.frameCount, 24_000);
	await pcm.dispose();
});

test('scalar projection respects source clocks and leaves other timing owners untouched', () => {
	const project = document(240), clip = project.clips[0];
	const halfRate = clipTimePitchPlaybackProjection(project, { ...clip, sourceDurationFrames: 24_000 }, { sampleRate: 24_000 });
	assert.equal(halfRate.speedRatio, 2);
	for (const other of [{ ...clip, anchor: 'samples' }, { ...clip, musicalExtent: 'seconds' },
		{ ...clip, linkPitchAndTempo: true }, { ...clip, warpMap: { points: [] } },
		{ ...clip, opaqueExtensions: { 'org.soundscaper.clip-loop/v1': { periodFrames: 48_000, offsetFrames: 0 } } }]) {
		assert.equal(clipTimePitchPlaybackProjection(project, other, { sampleRate: 48_000 }), other);
	}
	assert.equal(resolveRuntimeClipProjection(project, clip).speedRatio, 1, 'general command geometry retains authored speed');
});

test('playback rate projection reuses resolved musical timing across a large clip batch', () => {
	let eventReads = 0;
	const events = new Proxy(createFixtureArray(128, (index) => ({
		beat: { num: index, den: 1 }, bpm: { num: index % 2 ? 60 : 120, den: 1 },
	})), { get(target, key, receiver) {
		if (typeof key === 'string' && /^\d+$/u.test(key)) eventReads += 1;
		return Reflect.get(target, key, receiver);
	} });
	const clips = createFixtureArray(500, (index) => ({
		id: `clip-${index}`, kind: 'audio', sourceId: 'original', anchor: 'musical', musicalExtent: 'beat',
		musicalStartBeat: { num: 129, den: 1 }, musicalDurationBeats: { num: 1, den: 1 },
		sourceStartFrame: 0, sourceDurationFrames: 48_000, speedRatio: 0.5,
	}));
	const projected = resolveTimePitchPlaybackProject({ schemaVersion: 11, sampleRate: 48_000,
		tempoMap: { mode: 'musical', events }, sources: [{ id: 'original', sampleRate: 24_000 }], clips, tracks: [],
	});
	assert.equal(projected.clips.length, 500);
	assert.ok(projected.clips.every(clip => clip.speedRatio === 2 && clip.durationFrames === 48_000));
	assert.ok(clips.every(clip => clip.speedRatio === 0.5));
	assert.ok(eventReads < 1_000, `${eventReads} tempo reads for one 128-event map`);
});

test('playback projects the source clocks only when a musical clip needs its rate', () => {
	let sourceReads = 0;
	const sources = createFixtureArray(2_000, (i) => ({
		get id() { sourceReads += 1; return `source-${i}`; }, sampleRate: 48_000,
	}));
	const fixed = { id: 'plain', kind: 'audio', sourceId: 'source-1999', timelineStartFrame: 0,
		durationFrames: 100, sourceStartFrame: 0, sourceDurationFrames: 100, speedRatio: 1,
	};
	const project = { schemaVersion: 11, sampleRate: 48_000, clips: [fixed], tracks: [], sources };
	for (let run = 0; run < 100; run += 1) assert.equal(resolveTimePitchPlaybackProject(project).clips[0]?.durationFrames, 100);
	assert.equal(sourceReads, 0);
	const musical = { ...fixed, id: 'musical', anchor: 'musical', musicalExtent: 'beat',
		musicalStartBeat: 0, musicalDurationBeats: 1, sourceDurationFrames: 48_000,
	};
	const projected = resolveTimePitchPlaybackProject({ ...project, tempoMap: document(120).tempoMap,
		clips: [fixed, musical, { ...musical, id: 'missing', sourceId: 'unavailable' }],
	});
	assert.deepEqual(projected.clips.map(clip => clip.speedRatio), [1, 2, 1]);
	assert.equal(sourceReads, 2_000);
});

test('playback computes a musical scalar without resolving the projected annotations again', () => {
	const base = document(240);
	let sequenceReads = 0;
	const sequences = createFixtureArray(128, (index) => ({
		get id() { sequenceReads += 1; return `sequence-${index}`; },
	}));
	const timelineAnnotations = createFixtureArray(2_000, (index) => ({
		id: `annotation-${index}`, sequenceId: `sequence-${index % 128}`, kind: 'marker', anchor: 'sample', positionFrame: index,
	}));
	const projected = resolveTimePitchPlaybackProject({ ...base, sequences, timelineAnnotations });
	assert.equal(isRuntimeProjectProjection(projected), true);
	assert.equal(projected.clips[0]?.speedRatio, 2);
	assert.equal(projected.timelineAnnotations?.length, 2_000);
	assert.equal(projected.timelineAnnotations?.[1_999]?.timelineStartFrame, 1_999);
	assert.equal(sequenceReads, 128);
});

test('tempo-derived rate changes cache identity and output length without changing source custody', async () => {
	const base = document(120), faster = document(240);
	const describe = async (project: ReturnType<typeof document>) => {
		const [pair] = cacheService(project).projectTimePitchPairs(project); assert.ok(pair);
		return deriveClipTimePitchCachePlan(pair.clip, pair.source, { projectSampleRate: 48_000 });
	};
	const first = await describe(base), second = await describe(faster);
	assert.notEqual(first.finalKey, second.finalKey);
	assert.equal(first.outputFrames, 48_000); assert.equal(second.outputFrames, 24_000);
	assert.deepEqual(first.sourceIdentity, second.sourceIdentity);
	assert.deepEqual(first.sourceRange, second.sourceRange);
});

test('source audition retains the effective scalar when detaching a beat clip from its original anchor', () => {
	const canonical = document(240, 0), original = canonical.clips[0];
	const resolved = resolveRuntimeClipProjection(canonical, original);
	const preview = createClipSourcePreviewProject({ id: canonical.id, sampleRate: 48_000,
		tempoMap: canonical.tempoMap, sources: [{ id: 'source', sampleRate: 48_000, frameCount: 48_000, channelCount: 1 }],
		clips: [{ ...resolved, id: 'clip', sourceId: 'source' }] }, 'clip');
	assert.equal(preview.clips?.find(clip => clip.id === 'clip')?.speedRatio, 2);
	assert.equal(original.speedRatio, 1);
});

for (const bpm of [60, 120, 240]) test(`normalization retains the prepared ${bpm}bpm musical rate after anchor detachment`, async () => {
	const project = document(bpm, 0);
	const original = project.clips[0];
	const clip = { ...resolveRuntimeClipProjection(project, original), id: 'clip', sourceId: 'source' };
	let loaded: EngineProject | null = null;
	let disposed = false;
	await renderClipNormalizationAudio({ sourceChunkProviders: new Map(), async prepare(actual) { assert.ok(actual && typeof actual === 'object' && 'id' in actual); assert.equal(actual.id, project.id); },
		createEngine() { return { loadProject(actual) { loaded = actual; }, async renderMix() {
			assert.ok(loaded);
			assert.equal(loaded.clips?.[0]?.speedRatio, bpm / 120, 'cache admission and detached render must share a clock');
			return { channels: [new Float32Array(clip.durationFrames)] };
		}, async play() {}, pause() {}, stop() {}, seek: frame => frame, setLoop() {}, setPlayRange() {},
			subscribePosition: () => () => {}, dispose() { disposed = true; } }; } },
		{ ...project, clips: [clip], tracks: [{ id: 'voice', type: 'audio', name: 'Voice', clipIds: ['clip'] }] },
		clip, null, new AbortController().signal);
	assert.equal(disposed, true);
	assert.equal(original.speedRatio, 1, 'measurement cannot rewrite the canonical edit setting');
});
