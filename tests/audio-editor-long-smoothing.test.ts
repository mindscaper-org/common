/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createSmoothSampleRange, persistImmutableSampleEdit } from '../src/common/editor/sample-edit.js';
import { createAudioSource } from '../src/common/editor/project-media-factory.ts';
import type { SampleEditStore } from '../src/common/editor/sample-edit-types.ts';
import { createProjectStore } from '../src/common/editor/storage.js';
import { getMemoryDatabase } from '../src/common/editor/storage/memory-backend.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createFixtureArray, createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const CHUNK_FRAMES = 65_536;
const SOURCE_FRAMES = CHUNK_FRAMES * 7 + 7;
const RADIUS = 3;
const START = CHUNK_FRAMES + 17;

for (const length of [17, 262_145]) test(`zoomed-out Smooth accepts ${length} frames as one sparse edit`, async context => {
	const { controller, store } = await controllerSession(context);
	const left = createFixtureSamples(SOURCE_FRAMES, (frame) => ((frame * 13 % 47) - 23) / 32);
	const right = createFixtureSamples(SOURCE_FRAMES, (frame) => ((frame * 7 % 13) - 6) / 16);
	const bytes = Uint8Array.from(encodeWav([left, right], { sampleRate: 48_000, float: true }));
	await controller.actions.project.importFiles([new File([bytes], 'Click.wav', { type: 'audio/wav' })]);
	const project = clipboardProject(controller.project);
	const clip = project.clips[0], source = project.sources[0], track = project.tracks[0];
	assert.ok(clip?.kind === 'audio' && source?.kind === 'audio' && track);
	assert.equal(source.frameCount, SOURCE_FRAMES);
	controller.actions.timeline.setZoom(100);
	controller.actions.timeline.selectClip(clip.id);
	const start = length < CHUNK_FRAMES ? 2 * CHUNK_FRAMES - 8 : START;
	const end = start + length;
	controller.actions.timeline.setExactSelection(start, end, { trackIds: [track.id], clipIds: [clip.id] });
	assert.equal(controller.getSnapshot().sampleEdit.available, false);
	const history = controller.getSnapshot().history.undoEntries.length;
	const result = await controller.actions.sampleEdit.smooth({ clipId: clip.id, channel: 0, radius: RADIUS });
	assert.ok(result);
	const after = clipboardProject(controller.project);
	const edited = after.sources.find(candidate => candidate.id === after.clips[0]?.sourceId);
	assert.ok(edited?.kind === 'audio' && edited.id !== source.id);
	const metadata = await store.getSourceMetadata(edited.storageKey);
	const firstChunk = Math.floor(start / CHUNK_FRAMES);
	const lastChunk = Math.floor((end - 1) / CHUNK_FRAMES);
	assert.equal(metadata?.storage, 'copy-on-write');
	assert.equal(metadata.baseSourceId, source.id);
	assert.equal(metadata.overrideChunkCount, lastChunk - firstChunk + 1);
	assert.deepEqual(result.changedChunkIndices, createFixtureArray(lastChunk - firstChunk + 1, (index) => firstChunk + index));
	const expected = new Float32Array(left);
	for (let frame = start; frame < end; frame++) {
		let sum = 0;
		for (let offset = -RADIUS; offset <= RADIUS; offset++) sum += left[frame + offset]! * (RADIUS + 1 - Math.abs(offset));
		expected[frame] = sum / (RADIUS + 1) ** 2;
	}
	assertPcmChannelsEqual(await readCustodyPcm(store, edited), [expected, right]);
	assertPcmChannelsEqual(await readCustodyPcm(store, source), [left, right]);
	assert.equal(controller.getSnapshot().history.undoEntries.length, history + 1);
	controller.actions.edit.undo();
	assert.equal(clipboardProject(controller.project).clips[0]?.sourceId, source.id);
	controller.actions.edit.redo();
	assert.equal(clipboardProject(controller.project).clips[0]?.sourceId, edited.id);
});

test('a rejected streamed replacement leaves no sparse chunks behind and the edit can retry', async context => {
	const databaseName = context.name;
	const store = createProjectStore({ indexedDB: null, databaseName, preferOpfs: false });
	context.after(async () => { await store.close(); });
	const memory = getMemoryDatabase(databaseName);
	const writer = await store.beginSourceWrite('base', { sampleRate: 48_000, channelCount: 1, chunkFrames: 4 });
	for (const value of [.1, .2, .3]) await writer.write([new Float32Array(4).fill(value)]);
	await writer.commit({ chunkFrames: 4 });
	const baseKeys = [...memory.sourceChunks.keys()];
	const stop = new AbortController();
	let closed = false;
	async function* cancelled() {
		try {
			yield { index: 1, channels: [new Float32Array(4).fill(.8)] };
			assert.equal(await store.getSourceMetadata('derived'), null);
			assert.equal(memory.sourceChunks.size, baseKeys.length + 1);
			stop.abort();
			yield { index: 2, channels: [new Float32Array(4).fill(.9)] };
		} finally { closed = true; }
	}
	await assert.rejects(async () => store.writeDerivedSourceChunks('derived', 'base', cancelled(), { chunkFrames: 4 }, stop.signal), { name: 'AbortError' });
	assert.equal(closed, true);
	assert.deepEqual([...memory.sourceChunks.keys()], baseKeys);
	assert.equal(await store.getSourceMetadata('derived'), null);
	assert.equal((await store.readSourceChunk('base', 1))?.channels[0]?.[0], Math.fround(.2));
	async function* complete() {
		yield { index: 2, channels: [new Float32Array(4).fill(.9)] };
	}
	const result = await store.writeDerivedSourceChunks('derived', 'base', complete(), { chunkFrames: 4 });
	assert.equal(result.storage, 'copy-on-write');
	assert.equal(result.baseSourceId, 'base');
	assert.equal(result.overrideChunkCount, 1);
	assert.equal((await store.readSourceChunk('derived', 1))?.channels[0]?.[0], Math.fround(.2));
	assert.equal((await store.readSourceChunk('derived', 2))?.channels[0]?.[0], Math.fround(.9));
});


test('long smoothing keeps whole-source fallback writes bounded and respects an explicit limit', async () => {
	const source = createAudioSource({ id: 'legacy', frameCount: SOURCE_FRAMES, sampleRate: 48_000, channelCount: 1 });
	const clip = { id: 'clip', sourceId: source.id, timelineStartFrame: 0, sourceStartFrame: 0,
		durationFrames: SOURCE_FRAMES, sourceDurationFrames: SOURCE_FRAMES };
	assert.throws(() => createSmoothSampleRange({ clip, source, startFrame: 0, endFrame: 262_145, maximumFrames: 262_144 }), /cannot exceed 262144/u);
	const input = createFixtureSamples(SOURCE_FRAMES, (frame) => frame % 2 ? -.4 : .6);
	const written: Float32Array[] = [];
	const store: SampleEditStore = {
		async *readSourceChunks() {
			for (let start = 0; start < input.length; start += CHUNK_FRAMES) {
				const chunk = input.subarray(start, start + CHUNK_FRAMES);
				yield { index: start / CHUNK_FRAMES, frames: chunk.length, channels: [chunk] };
			}
		},
		beginSourceWrite() {
			return {
				write(channels) { assert.ok(channels[0]!.length <= CHUNK_FRAMES); written.push(channels[0]!.slice()); },
				commit() { return {}; },
				abort() { assert.fail('The complete smoothing read should reach publication.'); },
			};
		},
		deleteSource() {},
	};
	const firstEnd = 6 * CHUNK_FRAMES + 5;
	const secondStart = firstEnd + 7;
	const result = await persistImmutableSampleEdit({ store, source, sourceId: 'legacy-derived', smooth: {
		startFrame: 0, endFrame: SOURCE_FRAMES, channel: null,
		segments: [{ startFrame: 0, endFrame: firstEnd }, { startFrame: secondStart, endFrame: SOURCE_FRAMES }],
	} });
	assert.deepEqual(result.changedChunkIndices, createFixtureArray(8, (index) => index));
	assert.equal(written.length, 8);
	const resultSample = (frame: number) => written[Math.floor(frame / CHUNK_FRAMES)]?.[frame % CHUNK_FRAMES];
	for (const frame of [0, firstEnd - 1, firstEnd, secondStart - 1, secondStart, SOURCE_FRAMES - 1]) {
		const selected = frame < firstEnd || frame >= secondStart;
		let weighted = 0;
		let weights = 0;
		for (let offset = -2; offset <= 2; offset += 1) {
			const sample = input[frame + offset];
			if (sample === undefined) continue;
			const weight = 3 - Math.abs(offset);
			weighted += sample * weight;
			weights += weight;
		}
		assert.equal(resultSample(frame), selected ? Math.fround(weighted / weights) : input[frame]);
	}
});
