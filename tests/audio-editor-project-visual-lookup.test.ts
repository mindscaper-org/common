/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectVisualService, type ProjectVisualProject } from '../src/common/editor/controller/document/project-visual-service.ts';
import { deferred } from './helpers/async-test-control.ts';

function fixture(getProject: () => ProjectVisualProject, immutableGenerations = false, projectDurationFrames = () => 2_000, missingSourceIds = new Set<string>()) {
	return createProjectVisualService({
		getProject, immutableGenerations, captureProject: () => null, assertProject() {},
		missingSourceIds, sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames,
		store: { loadMediaAsset: async () => null, listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => null, revokeObjectURL() {} },
	});
}

test('a large viewport visits each immutable visual inventory a bounded number of times', (context) => {
	const size = 2_000;
	const clips = Array.from({ length: size }, (_, index) => Object.freeze({
		id: `clip-${index}`, kind: 'audio', sourceId: `source-${index}`,
		timelineStartFrame: index, sourceStartFrame: 0, durationFrames: 1,
	}));
	const sources = clips.map(({ sourceId }) => Object.freeze({ id: sourceId, kind: 'audio' }));
	const membership = instrument(clips.map(({ id }) => id));
	const track = Object.freeze({ id: 'track', clipIds: membership.values });
	const clipInventory = instrument(clips), sourceInventory = instrument(sources);
	const project = Object.freeze({ id: 'project', schemaVersion: 1, sampleRate: 48_000,
		clips: clipInventory.values, sources: sourceInventory.values, tracks: Object.freeze([track]),
	});
	const service = fixture(() => project, true);
	context.after(() => service.dispose());
	const visuals = service.getVisibleClips({ startFrame: 0, endFrame: size });
	assert.equal(visuals.length, size);
	for (let index = 0; index < size; index += 1) {
		assert.equal(visuals[index]?.clip, clips[index]);
		assert.equal(visuals[index]?.source, sources[index]);
		assert.equal(visuals[index]?.track, track);
	}
	assert.ok(clipInventory.visits <= size * 4, `${clipInventory.visits} clip visits for ${size} clips`);
	assert.ok(sourceInventory.visits <= size * 4, `${sourceInventory.visits} source visits for ${size} sources`);
	assert.ok(membership.visits <= size * 4, `${membership.visits} membership visits for ${size} clips`);
	const clipVisits = clipInventory.visits, sourceVisits = sourceInventory.visits;
	for (const clip of clips.slice(-100)) assert.equal(service.getClipVisualData(clip.id)?.clip, clip);
	assert.equal(clipInventory.visits, clipVisits);
	assert.equal(sourceInventory.visits, sourceVisits);
});

test('timeline visual lookup follows edited collections and mutable track membership', (context) => {
	const clip = { id: 'clip', sourceId: 'original', kind: 'audio' };
	const original = { id: clip.sourceId, kind: 'audio' }, replacement = { id: 'replacement', kind: 'audio' };
	const primary = { id: 'primary', clipIds: [clip.id] }, secondary = { id: 'secondary', clipIds: [clip.id] };
	const clips = [clip];
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, clips,
		sources: Object.freeze([original, replacement]), tracks: Object.freeze([primary, secondary]),
	};
	const service = fixture(() => project);
	context.after(() => service.dispose());
	assert.equal(service.getClipVisualData(clip.id)?.track, primary);
	assert.equal(service.getClipVisualData(clip.id)?.source, original);
	primary.clipIds.length = 0;
	original.id = 'old';
	clip.sourceId = replacement.id;
	assert.equal(service.getClipVisualData(clip.id)?.track, secondary);
	assert.equal(service.getClipVisualData(clip.id)?.source, replacement);
	clip.sourceId = 'old';
	assert.equal(service.getClipVisualData(clip.id)?.source, original);
	const edited = Object.freeze({ ...clip, id: 'edited', sourceId: replacement.id });
	project = { ...project, clips: Object.freeze([edited]) };
	assert.equal(service.getClipVisualData(clip.id), null);
	assert.equal(service.getClipVisualData(edited.id)?.clip, edited);
});

test('a viewport with an explicit end skips the whole-project duration calculation', (context) => {
	const clip = { id: 'clip', sourceId: 'original', kind: 'audio', timelineStartFrame: 0, sourceStartFrame: 0, durationFrames: 10 };
	const project = { id: 'project', schemaVersion: 1, sampleRate: 48_000,
		clips: [clip], sources: [{ id: clip.sourceId, kind: 'audio' }], tracks: [],
	};
	let durationReads = 0;
	const service = fixture(() => project, false, () => { durationReads += 1; return 10; });
	context.after(() => service.dispose());
	assert.deepEqual(service.getVisibleClips({ startFrame: 0, endFrame: 5 }).map(result => result?.clip), [clip]);
	assert.equal(durationReads, 0);
	assert.deepEqual(service.getVisibleClips({ startFrame: 5 }).map(result => result?.clip), [clip]);
	assert.equal(durationReads, 1);
});

function instrument<Value>(items: Value[]) {
	let visits = 0;
	const values = new Proxy(Object.freeze(items), {
		get(target, key, receiver) {
			if (typeof key === 'string' && /^\d+$/u.test(key)) visits += 1;
			return Reflect.get(target, key, receiver);
		},
	});
	return { values, get visits() { return visits; } };
}

test('a viewport resolves musical timeline clips without projecting Project Bin rows', (context) => {
	const clip = { id: 'musical', sourceId: 'original', kind: 'audio', anchor: 'musical',
		musicalStartBeat: { num: 2, den: 1 }, musicalExtent: 'beat', musicalDurationBeats: { num: 1, den: 1 },
		sourceStartFrame: 0, sourceDurationFrames: 24_000,
	};
	const bin = instrument(Array.from({ length: 2_000 }, (_, index) => ({
		id: `bin-${index}`, sourceId: clip.sourceId, kind: 'audio', timelineStartFrame: 0, sourceStartFrame: 0, durationFrames: 12,
	})));
	const project = { id: 'project', schemaVersion: 1, sampleRate: 48_000,
		tempoMap: { mode: 'musical', events: [{ beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } }] },
		clips: [clip], sources: [{ id: clip.sourceId, kind: 'audio' }], tracks: [], projectBin: { clips: bin.values },
	};
	const service = fixture(() => project);
	context.after(() => service.dispose());
	assert.deepEqual(service.getVisibleClips({ startFrame: 0, endFrame: 48_000, overscanFrames: 0 }), []);
	assert.equal(service.getVisibleClips({ startFrame: 48_000, endFrame: 48_001, overscanFrames: 0 })[0]?.clip, clip);
	assert.deepEqual(service.getVisibleClips({ startFrame: 72_000, endFrame: 72_001, overscanFrames: 0 }), []);
	assert.equal(bin.visits, 0, 'unrelated Project Bin rows stay outside the viewport projection');
});

test('Project Bin visuals reuse row and compound-item indexes within a committed snapshot', (context) => {
	const groups = 1_000;
	const authored = Array.from({ length: groups }, (_, index) => [
		{ id: `audio-${index}`, kind: 'audio', sourceId: 'audio', binItemId: `item-${index}` },
		{ id: `video-${index}`, kind: 'video', sourceId: 'video', binItemId: `item-${index}` },
	]).flat();
	const inventory = instrument(authored);
	const sources = instrument([{ id: 'video', kind: 'video' }, { id: 'audio', kind: 'audio' }]);
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 17, clips: [], tracks: [],
		sources: sources.values, projectBin: { clips: inventory.values },
	};
	const service = fixture(() => project, true);
	context.after(() => service.dispose());
	for (let index = 0; index < authored.length; index += 2) {
		const audio = authored[index]!, video = authored[index + 1]!;
		for (const row of [audio, video]) {
			const visual = service.getProjectBinClipVisualData(row.id);
			assert.equal(visual?.clip, row);
			assert.equal(visual.videoClip, video);
			assert.deepEqual(visual.itemClips, [audio, video]);
			assert.ok(Object.isFrozen(visual.itemClips));
		}
	}
	assert.ok(inventory.visits <= authored.length * 2, `${inventory.visits} visits for ${authored.length} rows`);
	assert.ok(sources.visits <= 4, `${sources.visits} source visits for two sources`);
	const alternate = { ...authored[1]!, id: 'alternate' };
	project = { ...project, projectBin: { clips: [alternate, authored[0]!, authored[1]!] } };
	assert.equal(service.getProjectBinClipVisualData(authored[0]!.id)?.videoClip, alternate);
});

test('mutable and legacy Bin lookups preserve their document-specific grouping rules', (context) => {
	const audio = { id: 'audio', kind: 'audio', sourceId: 'audio', binItemId: 'item' };
	const video = { id: 'video', kind: 'video', sourceId: 'video', binItemId: 'item' };
	const clips = [audio, video];
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 17, sources: [], clips: [], tracks: [], projectBin: { clips } };
	const service = fixture(() => project);
	const immutable = fixture(() => project, true);
	context.after(async () => { await service.dispose(); await immutable.dispose(); });
	assert.equal(service.getProjectBinClipVisualData(audio.id)?.videoClip, video);
	video.binItemId = 'separate';
	assert.equal(service.getProjectBinClipVisualData(audio.id)?.videoClip, undefined);
	video.binItemId = audio.binItemId;
	project = { ...project, schemaVersion: 1 };
	for (const reader of [service, immutable]) {
		assert.equal(reader.getProjectBinClipVisualData(audio.id)?.videoClip, undefined);
		assert.deepEqual(reader.getProjectBinClipVisualData(video.id)?.itemClips, [video]);
	}
});

test('checking selected missing media skips source indexing when no timeline clip can match', (context) => {
	const sources = instrument(Array.from({ length: 2_000 }, (_, index) => ({ id: `source-${index}`, kind: 'audio' })));
	const available = { id: 'available', kind: 'audio', sourceId: 'source-0' };
	const missing = { id: 'missing', kind: 'audio', sourceId: 'source-1999' };
	const project = { id: 'project', schemaVersion: 1, clips: [available, missing], sources: sources.values, tracks: [] };
	const service = fixture(() => project, false, undefined, new Set([missing.sourceId]));
	context.after(() => service.dispose());
	assert.equal(service.hasMissingTimelineSources({ ...project, clips: [available] }, { allowVerifiedVideoProxy: true }), false);
	assert.equal(service.hasMissingTimelineSources(project, { audioOnly: true, excludedSourceIds: new Set([missing.sourceId]) }), false);
	assert.equal(service.hasMissingTimelineSources({ ...project, clips: [{ ...missing, kind: 'video' }] }, { audioOnly: true }), false);
	assert.equal(sources.visits, 0, 'unmatchable clips need no source inventory');
	assert.equal(service.hasMissingTimelineSources(project, { audioOnly: true }), true);
	assert.equal(sources.visits, 2_000);
});

test('Source Monitor reads reuse the source index and refresh it on a new document generation', (context) => {
	const sources = instrument(Array.from({ length: 2_000 }, (_, index) => ({ id: `video-${index}`, kind: 'video' })));
	const sourceId = 'video-1999';
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, sources: sources.values, clips: [], tracks: [] };
	const service = fixture(() => project, true);
	context.after(() => service.dispose());
	for (let index = 0; index < 100; index += 1) assert.equal(service.getVideoSourceVisualData(sourceId)?.source.id, sourceId);
	assert.equal(sources.visits, 2_000);
	const replacement = { id: sourceId, kind: 'video', storageKey: 'replacement' };
	project = { ...project, sources: [replacement] };
	assert.equal(service.getVideoSourceVisualData(sourceId)?.source, replacement);
	project = { ...project, sources: [] };
	assert.equal(service.getVideoSourceVisualData(sourceId), null);
});

test('Source Monitor lookup keeps reading the current source for mutable documents', (context) => {
	const source = { id: 'video', kind: 'video' };
	const replacement = { ...source, storageKey: 'new-media' };
	const project = { id: 'project', schemaVersion: 1, sources: [source], clips: [], tracks: [] };
	const service = fixture(() => project);
	context.after(() => service.dispose());
	assert.equal(service.getVideoSourceVisualData(source.id)?.source, source);
	project.sources[0] = replacement;
	assert.equal(service.getVideoSourceVisualData(source.id)?.source, replacement);
});

test('repeated viewports reuse exact geometry until the committed tempo changes', (context) => {
	const fixed = { id: 'fixed', kind: 'audio', sourceId: 'original', timelineStartFrame: 48_001, sourceStartFrame: 0, durationFrames: 1 };
	const musical = { id: 'musical', kind: 'audio', sourceId: 'original', anchor: 'musical', musicalExtent: 'beat',
		musicalStartBeat: { num: 2, den: 1 }, musicalDurationBeats: { num: 1, den: 1 }, sourceStartFrame: 0, sourceDurationFrames: 24_000,
	};
	const unused = Array.from({ length: 1_998 }, (_, i) => ({ ...fixed, id: `outside-${i}`, timelineStartFrame: i }));
	const clips = instrument([fixed, musical, ...unused]);
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, sampleRate: 48_000,
		tempoMap: { mode: 'musical', events: [{ beat: { num: 0, den: 1 }, bpm: { num: 120, den: 1 } }] },
		clips: clips.values, sources: [{ id: 'original', kind: 'audio' }], tracks: [],
	};
	const service = fixture(() => project, true);
	context.after(() => service.dispose());
	const bounds = { startFrame: 48_001, endFrame: 48_002, overscanFrames: 0 };
	for (let i = 0; i < 20; i += 1) assert.deepEqual(service.getVisibleClips(bounds).map(visual => visual?.clip), [fixed, musical]);
	assert.equal(clips.visits, 4_000);
	project = { ...project, tempoMap: { mode: 'musical', events: [{ beat: { num: 0, den: 1 }, bpm: { num: 60, den: 1 } }] } };
	assert.deepEqual(service.getVisibleClips(bounds).map(visual => visual?.clip), [fixed]);
	assert.deepEqual(service.getVisibleClips({ startFrame: 96_000, endFrame: 96_001, overscanFrames: 0 }).map(visual => visual?.clip), [musical]);
});

test('viewport projections re-read geometry for mutable documents', (context) => {
	const clip = { id: 'clip', kind: 'audio', sourceId: 'source', timelineStartFrame: 0, sourceStartFrame: 0, durationFrames: 5 };
	const project = { id: 'project', schemaVersion: 1, sampleRate: 48_000, clips: [clip], sources: [], tracks: [] };
	const service = fixture(() => project);
	context.after(() => service.dispose());
	const bounds = { startFrame: 0, endFrame: 10, overscanFrames: 0 };
	assert.equal(service.getVisibleClips(bounds)[0]?.clip, clip);
	clip.timelineStartFrame = 20;
	assert.deepEqual(service.getVisibleClips(bounds), []);
});

test('synchronizing video previews skips the source inventory when no visual was requested', async (context) => {
	const sources = instrument(Array.from({ length: 2_000 }, (_, i) => ({ id: `audio-${i}`, kind: 'audio' })));
	const project = { id: 'project', schemaVersion: 1, sources: sources.values, clips: [], tracks: [] };
	const service = fixture(() => project, true);
	context.after(() => service.dispose());
	for (let index = 0; index < 100; index += 1) assert.equal(await service.synchronizeVideoSources(), false);
	assert.equal(sources.visits, 0);
});

test('video synchronization reuses the source index when only one preview was requested', async (context) => {
	let identityReads = 0;
	const camera = { id: 'camera', kind: 'video', storageKey: 'original',
		get contentSha256() { identityReads += 1; return 'a'.repeat(64); },
	};
	const inventory = instrument([
		...Array.from({ length: 1_999 }, (_, index) => ({ id: `audio-${index}`, kind: 'audio' })), camera,
	]);
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, sources: inventory.values, clips: [], tracks: [] };
	const service = createProjectVisualService({
		getProject: () => project, immutableGenerations: true, captureProject: () => null, assertProject() {},
		missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames: () => 10,
		store: { loadMediaAsset: async key => new Blob([key]), listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: blob => `blob:${blob.size}`, revokeObjectURL() {} },
	});
	context.after(() => service.dispose());
	assert.equal((await service.activateVideoSource(camera))?.mediaUrl, 'blob:8');
	assert.equal(service.getVideoSourceVisualData(camera.id)?.mediaUrl, 'blob:8');
	const visits = inventory.visits;
	identityReads = 0;
	for (let index = 0; index < 100; index += 1) assert.equal(await service.synchronizeVideoSources(), false);
	assert.equal(inventory.visits - visits, 0);
	assert.equal(identityReads, 0, 'unchanged immutable source rows reuse their accepted original identity');
	project = { ...project, sources: [{ ...camera, storageKey: 'replacement' }] };
	assert.equal(await service.synchronizeVideoSources(), true);
	assert.equal(service.getVideoSourceVisualData(camera.id)?.mediaUrl, 'blob:11');
	project = { ...project, sources: [] };
	assert.equal(await service.synchronizeVideoSources(), true);
	project = { ...project, sources: [camera] };
	assert.equal(await service.synchronizeVideoSources({ restoreHistory: true }), true);
	assert.equal(service.getVideoSourceVisualData(camera.id)?.mediaUrl, 'blob:8');
});

test('Source Monitor retains the source inventory index through edits to other fields', (context) => {
	const records = Array.from({ length: 2_000 }, (_, i) => Object.freeze({ id: `video-${i}`, kind: 'video' }));
	const inventory = instrument(records);
	const source = records[1_999]!;
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, title: 'Initial', sources: inventory.values, clips: [], tracks: [] };
	const service = fixture(() => project, true);
	context.after(() => service.dispose());
	for (let index = 0; index < 100; index += 1) {
		project = { ...project, title: `Title ${index}` };
		assert.equal(service.getVideoSourceVisualData(source.id)?.source, source);
	}
	assert.equal(inventory.visits, 2_000);
	const replacement = Object.freeze({ ...source, storageKey: 'replacement' });
	project = { ...project, sources: Object.freeze([replacement]) };
	assert.equal(service.getVideoSourceVisualData(source.id)?.source, replacement);
	project = { ...project, sources: Object.freeze([]) };
	assert.equal(service.getVideoSourceVisualData(source.id), null);
});

test('missing-media checks reuse the current source index and inspect an explicit inventory independently', (context) => {
	const missing = { id: 'missing', kind: 'video' };
	const inventory = instrument([
		...Array.from({ length: 1_999 }, (_, index) => ({ id: `available-${index}`, kind: 'audio' })), missing,
	]);
	const clip = { id: 'clip', sourceId: missing.id, kind: 'video' };
	const project = { id: 'project', schemaVersion: 1, sources: inventory.values, clips: [clip], tracks: [] };
	const service = fixture(() => project, true, undefined, new Set([missing.id]));
	context.after(() => service.dispose());
	for (let index = 0; index < 100; index += 1) {
		assert.equal(service.hasMissingTimelineSources(index % 2 ? project : undefined, { allowVerifiedVideoProxy: true }), true);
	}
	assert.equal(inventory.visits, 2_000);
	assert.equal(service.getVideoSourceVisualData(missing.id)?.source, missing);
	assert.equal(inventory.visits, 2_000);
	const clipWithLinkedAudio = { ...clip, kind: 'audio' };
	const alternate = { sources: [{ ...missing, kind: 'audio' }], clips: [clipWithLinkedAudio] };
	assert.equal(service.hasMissingTimelineSources(alternate, { audioOnly: true }), true);
	assert.equal(service.hasMissingTimelineSources({ ...alternate, sources: [missing] }, { audioOnly: true }), false);
	assert.equal(service.hasMissingTimelineSources(null, { allowVerifiedVideoProxy: true }), false);
});

test('narrow viewports prune projected rows and preserve authored order around a long clip', (context) => {
	const fixed = { kind: 'audio', sourceId: 'original', sourceStartFrame: 0, durationFrames: 1 };
	const right = { ...fixed, id: 'outside-right', timelineStartFrame: 2_000 };
	const near = { ...fixed, id: 'near', timelineStartFrame: 1_999 };
	const long = { ...fixed, id: 'long', timelineStartFrame: 0, durationFrames: 4_000 };
	const short = Array.from({ length: 1_997 }, (_, index) => ({ ...fixed, id: `short-${index}`, timelineStartFrame: index + 2 }));
	let timingReads = 0;
	const clips = new Proxy([right, near, long, ...short], {
		get(target, key, receiver) {
			if (key !== 'map') return Reflect.get(target, key, receiver);
			return (projectClip: (clip: typeof fixed & { id: string; timelineStartFrame: number }) => object) => target.map(clip => (
				new Proxy(projectClip(clip), { get(projected, field, record) {
					if (field === 'timelineStartFrame' || field === 'durationFrames') timingReads += 1;
					return Reflect.get(projected, field, record);
				} })
			));
		},
	});
	const project = { id: 'project', schemaVersion: 1, sampleRate: 48_000, clips, sources: [], tracks: [] };
	const service = fixture(() => project, true);
	context.after(() => service.dispose());
	const bounds = { startFrame: 1_999, endFrame: 2_000, overscanFrames: 0 };
	assert.deepEqual(service.getVisibleClips(bounds).map(visual => visual?.clip), [near, long]);
	assert.deepEqual(service.getVisibleClips(bounds).map(visual => visual?.clip), [near, long]);
	timingReads = 0;
	for (let index = 0; index < 100; index += 1) {
		assert.deepEqual(service.getVisibleClips(bounds).map(visual => visual?.clip), [near, long]);
	}
	assert.equal(timingReads, 0, 'the index no longer reads projected rows during viewport queries');
	assert.deepEqual(service.getVisibleClips({ startFrame: 2_000, endFrame: 2_001, overscanFrames: 1 }).map(visual => visual?.clip), [right, near, long]);
	assert.deepEqual(service.getVisibleClips({ startFrame: 4_000, endFrame: 4_100, overscanFrames: 0 }), []);
});


test('a pending video activation indexes each source inventory once across an unrelated edit', async () => {
	const camera = { id: 'camera', kind: 'video', storageKey: 'original' };
	const unrelated = Array.from({ length: 1_999 }, (_, index) => ({ id: `audio-${index}`, kind: 'audio' }));
	const original = instrument([...unrelated, camera]);
	const edited = instrument([{ ...unrelated[0]!, id: 'new-audio' }, ...unrelated.slice(1), camera]);
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, sources: original.values, clips: [], tracks: [] };
	const entered = deferred<void>(), body = deferred<Blob>();
	const service = createProjectVisualService({
		getProject: () => project, immutableGenerations: true, captureProject: () => null, assertProject() {},
		missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames: () => 10,
		store: { async loadMediaAsset() { entered.resolve(); return body.promise; },
			listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => 'blob:camera', revokeObjectURL() {} },
	});
	const pending = service.activateVideoSource(camera);
	try {
		await entered.promise;
		const previousReads = original.visits;
		project = { ...project, sources: edited.values };
		body.resolve(new Blob(['original']));
		assert.equal((await pending)?.mediaUrl, 'blob:camera');
		assert.ok(original.visits - previousReads <= 2_000, `${original.visits - previousReads} visits to the original source inventory`);
		assert.equal(service.getVideoSourceVisualData(camera.id)?.mediaUrl, 'blob:camera');
		assert.equal(edited.visits, 2_000);
	} finally {
		body.resolve(new Blob(['original']));
		await service.dispose();
		await pending;
	}
});

test('publishing derivatives reuses the live source index and releases only the owned picture', async (context) => {
	let identityReads = 0;
	const camera = { id: 'camera', kind: 'video', storageKey: 'original',
		get contentSha256() { identityReads += 1; return 'a'.repeat(64); },
	};
	const inventory = instrument([
		...Array.from({ length: 1_999 }, (_, index) => ({ id: `available-${index}`, kind: 'audio' })), camera,
	]);
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, sources: inventory.values, clips: [], tracks: [] };
	let allocated = 0;
	const released: string[] = [];
	const service = createProjectVisualService({
		getProject: () => project, immutableGenerations: true, captureProject: () => null, assertProject() {},
		missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
		projectDurationFrames: () => 10,
		store: { loadMediaAsset: async key => new Blob([key]), listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => `blob:${++allocated}`, revokeObjectURL: url => { released.push(url); } },
	});
	context.after(() => service.dispose());
	assert.equal((await service.activateVideoSource(camera))?.mediaUrl, 'blob:1');
	assert.equal(service.getVideoSourceVisualData(camera.id)?.mediaUrl, 'blob:1');
	const reads = inventory.visits;
	identityReads = 0;
	const derivative = { type: 'poster', blob: new Blob(['poster']) };
	for (let update = 0; update < 100; update += 1) assert.equal(service.publishVideoSourceDerivative(camera, derivative), true);
	assert.equal(inventory.visits - reads, 0);
	assert.equal(identityReads, 0, 'committed derivatives reuse the accepted media identity');
	assert.equal(service.getVideoSourceVisualData(camera.id)?.posterUrl, 'blob:101');
	assert.equal(released.length, 99);
	assert.ok(!released.includes('blob:1'));
	project = { ...project, sources: [{ ...camera, storageKey: 'replacement' }] };
	assert.equal(service.publishVideoSourceDerivative(camera, derivative), false);
	assert.equal(allocated, 101);
});

test('removing a newly identified video retires its preview in a mutable document', async (context) => {
	const first = { id: 'existing-video', kind: 'video' };
	const second = { id: 'identified-video', kind: 'audio' };
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1,
		sources: Object.freeze([first, second]), clips: [], tracks: [],
	};
	let allocated = 0;
	const revoked: string[] = [];
	const service = createProjectVisualService({
		getProject: () => project, captureProject: () => null, assertProject() {}, missingSourceIds: new Set(),
		sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(), projectDurationFrames: () => 10,
		store: { loadMediaAsset: async key => new Blob([key]), listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => `blob:${++allocated}`, revokeObjectURL: url => { revoked.push(url); } },
	});
	context.after(() => service.dispose());
	assert.equal((await service.activateVideoSource(first))?.mediaUrl, 'blob:1');
	second.kind = 'video';
	assert.equal((await service.activateVideoSource(second))?.mediaUrl, 'blob:2');
	project = { ...project, sources: Object.freeze([first]) };
	assert.equal(await service.synchronizeVideoSources(), true);
	assert.deepEqual(revoked, ['blob:2']);
	assert.equal(service.getVideoSourceVisualData(first.id)?.mediaUrl, 'blob:1');
});

test('original recovery and carrier retirement use the live indexed source', async (context) => {
	const camera = { id: 'camera', kind: 'video', storageKey: 'original' };
	const inventory = instrument([
		...Array.from({ length: 1_999 }, (_, index) => ({ id: `available-${index}`, kind: 'audio' })), camera,
	]);
	const project = { id: 'project', schemaVersion: 1, sources: inventory.values, clips: [], tracks: [] };
	const missing = new Set([camera.id]);
	let allocated = 0;
	const service = createProjectVisualService({
		getProject: () => project, immutableGenerations: true, captureProject: () => null, assertProject() {},
		missingSourceIds: missing, onVideoOriginalAvailable: id => { missing.delete(id); },
		sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(), projectDurationFrames: () => 10,
		store: { loadMediaAsset: async key => new Blob([key]), listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => `blob:${++allocated}`, revokeObjectURL() {} },
	});
	context.after(() => service.dispose());
	assert.equal(service.getVideoSourceVisualData(camera.id)?.available, false);
	const before = inventory.visits;
	assert.equal((await service.activateVideoSource(camera))?.mediaUrl, 'blob:1');
	assert.equal(service.getVideoSourceVisualData(camera.id)?.available, true);
	assert.equal(service.publishVideoSourceDerivative(camera, { type: 'poster', blob: new Blob(['poster']) }), true);
	assert.equal(await service.revokeVideoVisual(camera.id, 'blob:1', { retainDerivatives: true }), true);
	const visual = service.getVideoSourceVisualData(camera.id);
	assert.equal(visual?.mediaUrl, null);
	assert.equal(visual?.posterUrl, 'blob:2');
	assert.equal(inventory.visits - before, 0);
});

test('publishing a changed staged source never exposes or retains its old preview', async (context) => {
	const staged = { id: 'camera', kind: 'video', storageKey: 'staged' };
	let project: ProjectVisualProject = { id: 'project', schemaVersion: 1, sources: [], clips: [], tracks: [] };
	const reads: string[] = [], revoked: string[] = [];
	let allocated = 0;
	const service = createProjectVisualService({
		getProject: () => project, immutableGenerations: true, captureProject: () => null, assertProject() {}, missingSourceIds: new Set(),
		sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(), projectDurationFrames: () => 10,
		store: { async loadMediaAsset(key) { reads.push(key); return new Blob([key]); },
			listVideoDerivatives: async () => [], loadVideoDerivative: async () => null },
		url: { createObjectURL: () => `blob:${++allocated}`, revokeObjectURL: url => { revoked.push(url); } },
	});
	context.after(() => service.dispose());
	assert.equal((await service.activateVideoSource(staged))?.mediaUrl, 'blob:1');
	staged.storageKey = 'accepted';
	project = { ...project, sources: [staged] };
	assert.equal(service.getVideoSourceVisualData(staged.id)?.mediaUrl, null);
	assert.equal(await service.synchronizeVideoSources(), true);
	assert.equal(service.getVideoSourceVisualData(staged.id)?.mediaUrl, 'blob:2');
	assert.deepEqual(reads, ['staged', 'accepted']);
	assert.deepEqual(revoked, ['blob:1']);
});
