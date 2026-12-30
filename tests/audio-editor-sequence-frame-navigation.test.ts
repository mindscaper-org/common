/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	sequenceFrameAtSample,
	sequenceFrameBoundarySample,
	snapSampleToSequenceFrame,
	stepSampleBySequenceFrames,
} from '../src/common/editor/sequence-frame-navigation.ts';
import {
	resolveSequenceTimingView,
	sampleAtSequenceTimecodeLabel,
	sequenceTimecodeLabelAtSample,
} from '../src/common/editor/sequence-timing-model.ts';

const NTSC = { num: 30_000, den: 1_001 };
const FILM = { num: 24, den: 1 };
const PAL = { num: 25, den: 1 };

function project(sequence: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		sampleRate: 48_000,
		primarySequenceId: 'main-sequence',
		sequences: [{
			id: 'main-sequence',
			name: 'Main sequence',
			rate: { num: 30, den: 1 },
			dropFrame: false,
			startTimecode: { negative: false, hours: 0, minutes: 0, seconds: 0, frames: 0 },
			trackIds: [],
			...sequence,
		}],
	};
}

test('a sample resolves to the frame whose resolved boundary contains it', () => {
	for (const [input, expected] of [
		[0, 0],
		[1, 1_838],
		[2, 3_675],
	] as const) {
		assert.equal(sequenceFrameBoundarySample(input, FILM, 44_100), expected);
	}
	for (const [input, expected] of [
		[0, 0],
		[1_837, 0],
		[1_838, 1],
		[3_674, 1],
		[3_675, 2],
	] as const) {
		assert.equal(sequenceFrameAtSample(input, FILM, 44_100), expected);
	}
});

test('containment holds at every boundary of a fractional rate', () => {
	for (const [rate, sampleRate] of [[NTSC, 48_000], [FILM, 44_100], [PAL, 44_100]] as const) {
		for (let frame = 0; frame < 400; frame += 1) {
			const start = sequenceFrameBoundarySample(frame, rate, sampleRate);
			const end = sequenceFrameBoundarySample(frame + 1, rate, sampleRate);
			assert.ok(end > start, `empty frame ${frame}`);
			assert.equal(sequenceFrameAtSample(start, rate, sampleRate), frame);
			assert.equal(sequenceFrameAtSample(end - 1, rate, sampleRate), frame);
		}
	}
});

test('snapping honours explicit direction and leaves boundaries untouched', () => {
	for (const [input, input2, expected] of [
		[1_838, 'previous', 1_838],
		[1_838, 'next', 1_838],
		[1_838, 'nearest', 1_838],
		[2_000, 'previous', 1_838],
		[2_000, 'next', 3_675],
		[2_000, 'nearest', 1_838],
		[3_000, 'nearest', 3_675],
	] as const) {
		assert.equal(snapSampleToSequenceFrame(input, FILM, 44_100, input2), expected);
	}

});

test('stepping resolves onto the boundary it moves toward', () => {
	for (const [input, input2, expected] of [
		[0, 1, 1_838],
		[1_838, -1, 0],
		[2_000, 1, 3_675],
		[2_000, -1, 1_838],
		[0, -1, 0],
	] as const) {
		assert.equal(stepSampleBySequenceFrames(input, input2, FILM, 44_100), expected);
	}
	assert.equal(stepSampleBySequenceFrames(1_838, 10, FILM, 44_100), sequenceFrameBoundarySample(11, FILM, 44_100));
});

test('ten thousand steps never drift from the absolute origin', () => {
	let sample = 0;
	for (let step = 0; step < 10_000; step += 1) sample = stepSampleBySequenceFrames(sample, 1, FILM, 44_100);
	assert.equal(sample, sequenceFrameBoundarySample(10_000, FILM, 44_100));
	assert.equal(sample, 18_375_000);
	for (let step = 0; step < 10_000; step += 1) sample = stepSampleBySequenceFrames(sample, -1, FILM, 44_100);
	assert.equal(sample, 0);
});

test('a sequence view carries its label geometry and start offset', () => {
	const view = resolveSequenceTimingView(project({
		rate: NTSC,
		dropFrame: true,
		startTimecode: { negative: false, hours: 1, minutes: 0, seconds: 0, frames: 0 },
	}));
	assert.equal(view.id, 'main-sequence');
	assert.equal(view.nominalFrameRate, 30);
	assert.equal(view.startFrameCount, 107_892);
	assert.equal(sequenceTimecodeLabelAtSample(view, 0, 48_000), '01:00:00;00');
	assert.throws(() => resolveSequenceTimingView(project(), 'missing'), /Sequence missing is missing/);
});

test('sample positions and typed labels agree through the sequence view', () => {
	const view = resolveSequenceTimingView(project({ rate: PAL }));
	for (const [input, expected] of [
		[0, '00:00:00:00'],
		[1_919, '00:00:00:00'],
		[1_920, '00:00:00:01'],
	] as const) {
		assert.equal(sequenceTimecodeLabelAtSample(view, input, 48_000), expected);
	}
	assert.equal(sampleAtSequenceTimecodeLabel(view, '00:00:01:00', 48_000), 48_000);
	assert.equal(sampleAtSequenceTimecodeLabel(view, '-00:00:01:00', 48_000), 0);
});

test('a start timecode offsets labels without moving a sample', () => {
	const view = resolveSequenceTimingView(project({
		rate: PAL,
		startTimecode: { negative: false, hours: 0, minutes: 0, seconds: 10, frames: 0 },
	}));
	assert.equal(sequenceTimecodeLabelAtSample(view, 0, 48_000), '00:00:10:00');
	assert.equal(sampleAtSequenceTimecodeLabel(view, '00:00:11:00', 48_000), 48_000);
});
