/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { persistImmutableSampleEdit } from '../src/common/editor/sample-edit.js';
import type { SampleEditStore } from '../src/common/editor/sample-edit-types.ts';
import { smoothSampleReplacementChunks } from '../src/common/editor/sample-smoothing-chunks.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import { readCustodyPcm } from './helpers/audio-project-archive-pcm-custody.ts';
import { audioRenderCustody } from './helpers/audio-render-custody.ts';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const SAMPLE_RATE = 48_000;

function signal(frames: number) {
	return createFixtureSamples(frames, (frame) => ((frame * 13 % 47) - 23) / 32);
}

function expectedSmoothedPcm(input: Float32Array, start: number, end: number, radius: number) {
	const output = input.slice();
	for (let frame = start; frame < end; frame += 1) {
		let sum = 0;
		let weights = 0;
		for (let offset = -radius; offset <= radius; offset += 1) {
			const sample = input[frame + offset];
			if (sample === undefined) continue;
			const weight = radius + 1 - Math.abs(offset);
			sum += sample * weight;
			weights += weight;
		}
		output[frame] = Math.max(-1, Math.min(1, sum / weights));
	}
	return output;
}

for (const chunkFrames of [2, 4096]) test(`Archive Open keeps ${chunkFrames}-frame source chunks editable through Pencil, Smooth, and Undo`, async context => {
	const frames = 2 * chunkFrames + 7;
	const input = signal(frames);
	const source = createAudioSource({ id: 'samples', sampleRate: SAMPLE_RATE, frameCount: frames, channelCount: 1, chunkFrames });
	const clip = createAudioClip({ id: 'clip', sourceId: source.id, durationFrames: frames, sourceDurationFrames: frames });
	const track = createAudioTrack({ id: 'track', clipIds: [clip.id] });
	const custody = await audioRenderCustody(context);
	const { controller, store } = custody;
	await custody.open(createSoundscaperProject({ id: `sample-edit-${chunkFrames}`, sources: [source], clips: [clip], tracks: [track] }), new Map([[source.id, [input]]]));
	assert.equal(clipboardProject(controller.project).sources[0]?.chunkFrames, chunkFrames);
	assert.ok((await custody.render(frames))[0]!.some(sample => sample !== 0));
	controller.actions.timeline.selectClip(clip.id);
	controller.actions.timeline.setZoom(192_000);
	assert.equal(controller.getSnapshot().sampleEdit.available, true);
	const depth = controller.getSnapshot().history.undoEntries.length;
	const pencil = await controller.actions.sampleEdit.pencil({ clipId: clip.id, points: [{ timelineFrame: chunkFrames, value: .75 }] });
	assert.ok(pencil);
	assert.equal(pencil.source.chunkFrames, chunkFrames);
	assert.equal(pencil.metadata.baseSourceId, source.id);
	assert.deepEqual(pencil.changedChunkIndices, [1]);
	const expectedPencil = input.slice();
	expectedPencil[chunkFrames] = .75;
	assertPcmChannelsEqual(await readCustodyPcm(store, pencil.source), [expectedPencil]);
	assert.equal(controller.getSnapshot().history.undoEntries.length, depth + 1);
	controller.actions.edit.undo();
	assert.equal(clipboardProject(controller.project).clips[0]?.sourceId, source.id);
	controller.actions.timeline.setZoom(100);
	const start = chunkFrames - 1;
	const end = chunkFrames + 3;
	controller.actions.timeline.setExactSelection(start, end, { trackIds: [track.id], clipIds: [clip.id] });
	const smooth = await controller.actions.sampleEdit.smooth({ clipId: clip.id, radius: 7 });
	assert.ok(smooth);
	assert.equal(smooth.source.chunkFrames, chunkFrames);
	assert.equal(smooth.metadata.baseSourceId, source.id);
	assertPcmChannelsEqual(await readCustodyPcm(store, smooth.source), [expectedSmoothedPcm(input, start, end, 7)]);
	assertPcmChannelsEqual(await readCustodyPcm(store, source), [input]);
	assert.equal(controller.getSnapshot().history.undoEntries.length, depth + 1);
	controller.actions.edit.undo();
	assert.equal(clipboardProject(controller.project).clips[0]?.sourceId, source.id);
	controller.actions.edit.redo();
	assert.equal(clipboardProject(controller.project).clips[0]?.sourceId, smooth.source.id);
});

function inMemorySource(input: Float32Array, chunkFrames: number): SampleEditStore {
	return {
		async *readSourceChunks() {
			for (let start = 0; start < input.length; start += chunkFrames) {
				const chunk = input.subarray(start, start + chunkFrames);
				yield { index: start / chunkFrames, frames: chunk.length, channels: [chunk] };
			}
		},
		beginSourceWrite() { return assert.fail('Expected sparse replacement output'); },
		deleteSource() {},
	};
}

test('streamed smoothing reads the full radius around tiny chunks and at both source edges', async () => {
	const input = signal(35);
	const chunkFrames = 2;
	const source = createAudioSource({ id: 'tiny', sampleRate: SAMPLE_RATE, frameCount: input.length, channelCount: 1, chunkFrames });
	const output = new Float32Array(input.length);
	for await (const chunk of smoothSampleReplacementChunks(inMemorySource(input, chunkFrames), source,
		[{ startFrame: 0, endFrame: input.length }], null, 9, null)) {
		output.set(chunk.channels[0]!, chunk.index * chunkFrames);
	}
	assertPcmChannelsEqual([output], [expectedSmoothedPcm(input, 0, input.length, 9)]);
});

test('long Smooth keeps sparse chunk geometry when the selected radius spans several chunks', async () => {
	const chunkFrames = 8;
	const start = 31;
	const end = start + 262_145;
	const radius = 32;
	const input = signal(end + 17);
	const source = createAudioSource({ id: 'tiny', sampleRate: SAMPLE_RATE, frameCount: input.length, channelCount: 1, chunkFrames });
	const output = input.slice();
	const store = inMemorySource(input, chunkFrames);
	store.writeDerivedSourceChunks = async (_id, baseId, chunks, metadata) => {
		assert.equal(baseId, source.id);
		assert.equal(metadata.chunkFrames, chunkFrames);
		for await (const chunk of chunks) {
			assert.ok(chunk.channels[0]!.length <= chunkFrames);
			output.set(chunk.channels[0]!, chunk.index * chunkFrames);
		}
		return { baseSourceId: baseId };
	};
	const result = await persistImmutableSampleEdit({ store, source, sourceId: 'smoothed', smooth: { startFrame: start, endFrame: end, channel: null }, radius });
	assert.equal(result.source.chunkFrames, chunkFrames);
	assert.equal(result.changedChunkIndices[0], Math.floor(start / chunkFrames));
	assert.equal(result.changedChunkIndices.at(-1), Math.floor((end - 1) / chunkFrames));
	assertPcmChannelsEqual([output], [expectedSmoothedPcm(input, start, end, radius)]);
	assertPcmChannelsEqual([input], [signal(input.length)]);
});
