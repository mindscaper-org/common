/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { clipEnvelopeEvaluator } from '../src/common/editor/engine/clip-envelope-preparation.ts';
import { buildClipSchedulePlans } from '../src/common/editor/engine/clip-schedule-plan.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

function fixture() {
	let geometryReads = 0;
	const clips = createFixtureArray(1000, (index) => new Proxy(Object.freeze({ id: `clip-${index}`, sourceId: 'audio',
		timelineStartFrame: index * 40, durationFrames: 60, sourceStartFrame: index % 7, sourceDurationFrames: 60 }), {
		get(target, property, receiver) { if (property === 'timelineStartFrame' || property === 'durationFrames') geometryReads++; return Reflect.get(target, property, receiver) as unknown; },
	}));
	const clipIds = clips.map((clip) => clip.id).reverse();
	const track = { id: 'track', type: 'audio', clipIds };
	const sources = [{ id: 'audio', channelCount: 1 }];
	const project = Object.freeze({ clips: Object.freeze(clips), tracks: Object.freeze([track]), sources });
	const buffer = { length: 1000, sampleRate: 48000, numberOfChannels: 1, getChannelData: () => new Float32Array(1000) } as unknown as AudioBuffer;
	const input = {} as AudioNode;
	const options = { project, sources: new Map([['audio', buffer]]), trackInputs: new Map([['track', input]]), fromFrame: 491, toFrame: 501, sampleRate: 48000 };
	return { project, track, options, geometryReads: () => geometryReads, reset: () => { geometryReads = 0; } };
}
function comparable(plans: ReturnType<typeof buildClipSchedulePlans>) {
	return plans.map(({ clip, ...plan }) => ({ ...plan, clipId: clip.id }));
}

test('retained schedule geometry avoids full clip preparation with a mutable engine source inventory', () => {
	const subject = fixture(); const first = buildClipSchedulePlans(subject.options); subject.reset();
	const second = buildClipSchedulePlans(subject.options);
	assert.deepEqual(comparable(second), comparable(first));
	assert.ok(subject.geometryReads() < 10, `second range read ${subject.geometryReads()} geometry fields`);
	assert.deepEqual(second.map((plan) => plan.clip.id), ['clip-12', 'clip-11']);
	assert.deepEqual(second[0]!.crossfadeInRanges, [[0, 20]]);
});

test('source resolution stays live when immutable schedule geometry is retained', () => {
	const subject = fixture();
	let offset = 70;
	const cached = { ...subject.options, sourceResolver: () => ({ sourceStartFrame: offset }) };
	assert.equal(buildClipSchedulePlans(cached)[0]!.offsetFrame, 81);
	offset = 90; assert.equal(buildClipSchedulePlans(cached)[0]!.offsetFrame, 101);
});

test('indexed windows preserve fresh baseline plans across boundaries and nested overlaps', () => {
	const clips = [
		{ id: 'outer', timelineStartFrame: 0, durationFrames: 400 },
		{ id: 'left', timelineStartFrame: 20, durationFrames: 180 },
		{ id: 'right', timelineStartFrame: 100, durationFrames: 220 },
		{ id: 'same', timelineStartFrame: 100, durationFrames: 220 },
	].map((clip) => Object.freeze({ ...clip, sourceId: 'audio', sourceStartFrame: 0, sourceDurationFrames: Math.max(1, clip.durationFrames) }));
	const track = { id: 'track', type: 'audio', clipIds: Object.freeze(['right', 'left', 'outer', 'same']) };
	const project = Object.freeze({ clips: Object.freeze(clips), tracks: Object.freeze([track]) });
	const sample = fixture().options;
	for (const [fromFrame, toFrame] of [[0, 20], [20, 90], [90, 100], [100, 200], [200, 220], [320, 400], [400, 401]]) {
		const options = { ...sample, fromFrame: fromFrame!, toFrame: toFrame!, project };
		const indexed = buildClipSchedulePlans(options);
		const baseline = buildClipSchedulePlans({ ...options, project: { ...project } });
		assert.deepEqual(indexed, baseline, `${fromFrame}..${toFrame}`);
	}
});

test('clip envelope evaluation is retained across windows and invalidated by a point edit', () => {
	const envelope = [{ frame: 20, value: 0.5 }];
	const clip = { envelope };
	const previous = clipEnvelopeEvaluator({}, clip, 100);
	assert.equal(clipEnvelopeEvaluator({}, clip, 100), previous);
	assert.equal(previous(20), 0.5);
	envelope[0]!.value = 0.25;
	const edited = clipEnvelopeEvaluator({}, clip, 100);
	assert.notEqual(edited, previous);
	assert.equal(edited(20), 0.25);
	assert.equal(previous(20), 0.5);
});

test('cached and fresh overlap geometry agree for unbound and bound interchange identities', () => {
	const { options } = fixture();
	const clips = Object.freeze([
		Object.freeze({ id: 'left', sourceId: 73, timelineStartFrame: 0, durationFrames: 200, sourceDurationFrames: 200 }),
		Object.freeze({ id: 'right', sourceId: 'audio', timelineStartFrame: 100, durationFrames: 200, sourceDurationFrames: 200 }),
	]);
	const track = Object.freeze({ id: 'track', type: 'audio', clipIds: Object.freeze(['left', 'right']) });
	const source = { id: '73', channelCount: 1, frameCount: 1_000, sampleRate: 48_000,
		opaqueExtensions: Object.freeze({ 'soundscaper.interchange': Object.freeze({ format: 'otio', mediaId: 'original', offline: true }) }) };
	for (const bound of [false, true]) {
		const original = Object.freeze({ ...source, ...(bound ? { contentSha256: 'a'.repeat(64) } : {}) });
		const project = Object.freeze({ clips, tracks: Object.freeze([track]), sources: Object.freeze([original]) });
		const sources = new Map<string | number, AudioBuffer>(options.sources);
		if (bound) sources.set(73, sources.get('audio')!);
		const range = { ...options, sources, fromFrame: 110, toFrame: 120 };
		for (const offlineSampleRate of [undefined, 48_000]) {
			const settings = { ...range, ...(offlineSampleRate ? { offlineSampleRate } : {}) };
			const indexed = buildClipSchedulePlans({ ...settings, project });
			assert.deepEqual(indexed, buildClipSchedulePlans({ ...settings, project: { ...project } }));
			assert.deepEqual(indexed.find(plan => plan.clip.id === 'right')?.crossfadeInRanges, bound ? [[0, 100]] : []);
		}
	}
});

test('frozen getter-backed source and marker identities stay live across repeated schedules', () => {
	const { options } = fixture();
	const clips = Object.freeze([
		Object.freeze({ id: 'left', sourceId: 'original', timelineStartFrame: 0, durationFrames: 200, sourceDurationFrames: 200 }),
		Object.freeze({ id: 'right', sourceId: 'audio', timelineStartFrame: 100, durationFrames: 200, sourceDurationFrames: 200 }),
	]);
	const tracks = Object.freeze([Object.freeze({ id: 'track', type: 'audio', clipIds: Object.freeze(['left', 'right']) })]);
	for (const dynamicField of ['source', 'marker', 'inventory']) {
		let bound = false;
		const plainMarker = Object.freeze({ format: 'otio', mediaId: 'original', offline: true });
		const marker = dynamicField === 'marker' ? Object.freeze({ ...plainMarker, get offline() { return !bound; } }) : plainMarker;
		const description = { id: 'original', channelCount: 1, frameCount: 1_000, sampleRate: 48_000,
			opaqueExtensions: Object.freeze({ 'soundscaper.interchange': marker }) };
		const original = dynamicField === 'source'
			? Object.freeze({ ...description, get contentSha256() { return bound ? 'a'.repeat(64) : null; } }) : Object.freeze(description);
		const boundSource = Object.freeze({ ...description, contentSha256: 'a'.repeat(64) });
		const sources = [original];
		if (dynamicField === 'inventory') Object.defineProperty(sources, 0, { get: () => bound ? boundSource : original });
		const project = Object.freeze({ clips, tracks, sources: Object.freeze(sources) });
		const crossfade = () => buildClipSchedulePlans({ ...options, project, fromFrame: 110, toFrame: 120 })
			.find(plan => plan.clip.id === 'right')?.crossfadeInRanges;
		assert.deepEqual(crossfade(), [], dynamicField);
		bound = true;
		assert.deepEqual(crossfade(), [[0, 100]], dynamicField);
	}
});
