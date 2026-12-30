/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	createTimelinePlaybackFrameLoop,
	liveTimelinePositionFrame,
	lowRateTimelinePositionFrame,
	resolveTimelinePlaybackScroll,
} from '../src/common/editor/ui/timeline/timeline-playback-frame-loop.ts';

test('timeline playback frame loop owns one cancellable request chain', () => {
	let nextId = 1;
	let position = 120;
	const pending = new Map<number, FrameRequestCallback>();
	const cancelled: number[] = [];
	const rendered: number[] = [];
	const loop = createTimelinePlaybackFrameLoop({
		requestFrame(callback) {
			const id = nextId++;
			pending.set(id, (time) => {
				pending.delete(id);
				callback(time);
			});
			return id;
		},
		cancelFrame(id) {
			cancelled.push(id);
			pending.delete(id);
		},
		readPosition: () => position,
		renderPosition: (frame) => rendered.push(frame),
	});

	loop.start();
	loop.start();
	assert.deepEqual([...pending.keys()], [1]);
	pending.get(1)?.(0);
	assert.deepEqual(rendered, [120]);
	assert.deepEqual([...pending.keys()], [2]);
	position = 240;
	pending.get(2)?.(16);
	assert.deepEqual(rendered, [120, 240]);
	assert.deepEqual([...pending.keys()], [3]);
	loop.stop();
	assert.deepEqual(cancelled, [3]);
	loop.stop();
	loop.start();
	assert.deepEqual([...pending.keys()], [4]);
	loop.dispose();
	assert.deepEqual(cancelled, [3, 4]);
	loop.start();
	assert.equal(nextId, 5, 'disposed loops cannot restart');
});

function playbackFrames(playbackRate = 1, endFrame = 100_000) {
	let pending: FrameRequestCallback | undefined;
	let position: number | { positionFrame: number; framesPerSecond: number; startFrame: number; endFrame: number } = 0;
	let rendered = Number.NaN;
	const loop = createTimelinePlaybackFrameLoop({
		requestFrame(callback) { pending = callback; return 1; },
		cancelFrame() { pending = undefined; },
		readPosition: () => position,
		renderPosition(frame) { rendered = frame; },
	});
	loop.start();
	return {
		loop,
		paint(time: number, positionFrame: number, { raw = false, rate = playbackRate, start = 0, end = endFrame } = {}) {
			position = raw ? positionFrame : { positionFrame, framesPerSecond: 48_000 * rate, startFrame: start, endFrame: end };
			assert.ok(pending);
			pending(time);
			return rendered;
		},
	};
}

test('playback projects the stepped audio clock on each display frame after sound starts', () => {
	for (const displayHz of [60, 120, 144]) {
		const { paint } = playbackFrames();
		assert.equal(paint(0, 0), 0);
		assert.equal(paint(1000 / displayHz, 0), 0, 'scheduled playback may still be waiting for audio');
		let previous = paint(40, 1_152);
		for (let time = 40 + 1000 / displayHz; time < 1050; time += 1000 / displayHz) {
			const audioFrame = Math.floor(time / 24) * 1_152;
			const visible = paint(time, audioFrame);
			assert.ok(visible > previous, `visible playhead advanced at ${displayHz} Hz`);
			assert.ok(Math.abs(visible - audioFrame) <= 2_400, 'visual position stays within 50 ms of audio');
			previous = visible;
		}
	}
});

test('projection respects playback speed, the range end and a stalled clock', () => {
	const { paint } = playbackFrames(2, 20_000);
	assert.equal(paint(0, 0), 0);
	assert.equal(paint(25, 2_400), 2_400);
	assert.ok(paint(35, 2_400) > 3_120, 'advances close to double speed');
	for (let time = 45; time < 250; time += 10) assert.ok(paint(time, 2_400) <= 7_200);
	assert.equal(paint(250, 2_400), paint(260, 2_400), 'a stalled cursor holds at its prediction limit');
	assert.equal(paint(265, 19_800), 19_800, 'a distant forward jump reanchors');
	paint(275, 19_900);
	assert.equal(paint(285, 19_900), 20_000);
	assert.equal(paint(295, 20_000), 20_000);
});

test('loop wraps, seeks, rate changes and raw presentation discard the prediction', () => {
	const { loop, paint } = playbackFrames();
	assert.equal(paint(0, 9_000, { end: 9_999 }), 9_000);
	paint(20, 9_900, { end: 9_999 });
	assert.equal(paint(30, 9_900, { end: 9_999 }), 9_999);
	assert.equal(paint(40, 1_200, { end: 9_999 }), 1_200, 'a loop wrap lands on the reported frame');
	paint(60, 2_000, { end: 9_999 });
	assert.ok(paint(70, 2_000, { end: 9_999 }) > 2_000);
	loop.resetPosition();
	assert.equal(paint(80, 2_200, { end: 9_999 }), 2_200, 'an explicit nearby seek also reanchors');
	paint(90, 2_600, { end: 9_999 });
	assert.ok(paint(100, 2_600, { end: 9_999 }) > 2_600);
	assert.equal(paint(110, 2_600, { rate: 2, end: 9_999 }), 2_600, 'a speed change reanchors');
	paint(120, 3_200, { rate: 2, end: 9_999 });
	assert.ok(paint(130, 3_200, { rate: 2, end: 9_999 }) > 3_200);
	assert.equal(paint(140, 3_200, { rate: 2, start: 3_200, end: 9_999 }), 3_200, 'a new start reanchors');
	assert.equal(paint(150, 3_400, { raw: true }), 3_400);
	assert.equal(paint(160, 3_400), 3_400, 'resuming waits for the next observed audio advance');
	assert.equal(paint(500, 8_000), 8_000, 'resuming animation after a long gap reanchors');
});

test('interactive playhead position is exact when settled and bounded to four updates per second in motion', () => {
	const sampleRate = 48_000;
	for (const [input, input2, expected] of [
		[12_345, 'stopped', 12_345],
		[12_345, 'paused', 12_345],
		[12_345, 'playing', 12_000],
		[23_999, 'playing', 12_000],
		[24_000, 'recording', 24_000],
	] as const) {
		assert.equal(lowRateTimelinePositionFrame({ positionFrame: input, transportState: input2 }, sampleRate), expected);
	}
});

test('live playhead follows written frames during compacted recording and the engine otherwise', () => {
	const enginePosition = () => 48_000;
	for (const [input, input2, input3, expected] of [
		[100, 'recording', true, 100],
		[125, 'recording', true, 125],
		[100, 'recording', false, 48_000],
		[100, 'playing', false, 48_000],
	] as const) {
		assert.equal(liveTimelinePositionFrame({
			positionFrame: input, transportState: input2, compactedRecording: input3,
		}, enginePosition), expected);
	}
});

test('continuous recording advances past the finite backing engine without losing smooth playback position', () => {
	const recording = { transportState: 'recording', compactedRecording: false, positionFrame: 45 * 48_000 };
	assert.equal(liveTimelinePositionFrame(recording, () => 30 * 48_000), 45 * 48_000);
	assert.equal(liveTimelinePositionFrame(recording, () => 45 * 48_000 + 256), 45 * 48_000 + 256);
	assert.equal(liveTimelinePositionFrame({ ...recording, transportState: 'playing' }, () => 100), 100);
});

test('scroll-to-playhead advances by a page only after the playhead reaches the right edge', () => {
	assert.deepEqual(resolveTimelinePlaybackScroll({
		mode: 'page', playheadX: 999, scrollX: 0, viewportWidth: 1_000, leadingInset: 12,
	}), { suspended: false, targetScrollX: null });
	assert.deepEqual(resolveTimelinePlaybackScroll({
		mode: 'page', playheadX: 1_000, scrollX: 0, viewportWidth: 1_000, leadingInset: 12,
	}), { suspended: false, targetScrollX: 988 });
});

test('page follow returns to the earlier playhead when playback wraps across the viewport', () => {
	const viewport = { mode: 'page' as const, scrollX: 1_200, viewportWidth: 1_000, leadingInset: 12 };
	assert.deepEqual(resolveTimelinePlaybackScroll({ ...viewport, playheadX: 1_500 }),
		{ suspended: false, targetScrollX: null });
	assert.deepEqual(resolveTimelinePlaybackScroll({ ...viewport, playheadX: 120 }),
		{ suspended: false, targetScrollX: 108 });
	assert.deepEqual(resolveTimelinePlaybackScroll({ ...viewport, playheadX: 120, suspended: true }),
		{ suspended: true, targetScrollX: null });
});

test('pinned playhead centers continuously while playback following is engaged', () => {
	assert.deepEqual(resolveTimelinePlaybackScroll({
		mode: 'pinned', playheadX: 760, scrollX: 100, viewportWidth: 1_000, leadingInset: 12,
	}), { suspended: false, targetScrollX: 260 });
});

test('manual scrolling suspends playback following until the playhead returns on screen', () => {
	for (const mode of ['page', 'pinned'] as const) {
		assert.deepEqual(resolveTimelinePlaybackScroll({
			mode, playheadX: 760, scrollX: 1_000, viewportWidth: 1_000, leadingInset: 12,
			suspended: true,
		}), { suspended: true, targetScrollX: null });
	}
	assert.deepEqual(resolveTimelinePlaybackScroll({
		mode: 'pinned', playheadX: 1_012, scrollX: 1_000, viewportWidth: 1_000, leadingInset: 12,
		suspended: true,
	}), { suspended: false, targetScrollX: 512 });
	assert.deepEqual(resolveTimelinePlaybackScroll({
		mode: 'page', playheadX: 1_012, scrollX: 1_000, viewportWidth: 1_000, leadingInset: 12,
		suspended: true,
	}), { suspended: false, targetScrollX: null });
});
