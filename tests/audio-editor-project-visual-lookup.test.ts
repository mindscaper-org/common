/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectVisualService, type ProjectVisualProject } from '../src/common/editor/controller/document/project-visual-service.ts';

function fixture(getProject: () => ProjectVisualProject, immutableGenerations = false, projectDurationFrames = () => 2_000) {
	return createProjectVisualService({
		getProject, immutableGenerations, captureProject: () => null, assertProject() {},
		missingSourceIds: new Set(), sourceBuffers: new Map(), sourcePeaks: new Map(), waveformPcmWindows: new Map(),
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
