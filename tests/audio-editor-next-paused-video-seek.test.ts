/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { synchronizeVideoPreviewMedia } from '../src/common/editor/ui/workspace/video-preview-retime.ts';
import { mapVideoTimelineFrameToSource, registerVideoTimingIndex, unregisterVideoTimingIndex } from '../src/common/editor/video-source-time.ts';
import { createVideoTimingAssetPublication, validateVideoTimingAssetBytes } from '../src/common/editor/video-timing-asset.ts';

for (const state of ['paused', 'stopped']) test(`ordinary ${state} preview follows small forward and backward seeks`, () => {
	const video = media();
	synchronizeVideoPreviewMedia(video, { sourceTimeSeconds: 2 / 30 }, 1, state);
	assert.equal(video.currentTime, 2 / 30, 'two sequence frames must not be discarded as playback drift');
	synchronizeVideoPreviewMedia(video, { sourceTimeSeconds: 1 / 30 }, 1, state);
	assert.equal(video.currentTime, 1 / 30, 'one frame backward must present the earlier picture');
	assert.equal(video.pauses, 2);
	assert.equal(video.plays, 0);
});

test('continuous playback keeps its drift tolerance while exact retimed playback stays frame-addressed', () => {
	const video = media();
	synchronizeVideoPreviewMedia(video, { sourceTimeSeconds: 2 / 30, playbackRate: 2 }, 0.5, 'playing');
	assert.equal(video.currentTime, 0);
	assert.equal(video.playbackRate, 1);
	assert.equal(video.plays, 1);
	synchronizeVideoPreviewMedia(video, { sourceTimeSeconds: 2 / 30, exactPresentation: true }, 1, 'playing');
	assert.equal(video.currentTime, 2 / 30);
	assert.equal(video.pauses, 1);
	assert.equal(video.plays, 1);
});

test('paused preview seeks early within the registered picture without retiming continuous playback', () => {
	const video = media();
	const source = { id: 'indexed-preview', contentSha256: 'd'.repeat(64) };
	registerVideoTimingIndex(source, {
		timescale: 25, frameCount: 4, presentationTicks: [0n, 1n, 2n, 3n],
		finalFrameDurationTicks: 1n, endTicks: 4n,
	});
	try {
		synchronizeVideoPreviewMedia(video, { source, sourceTimeSeconds: 0.128 }, 1, 'playing');
		assert.equal(video.currentTime, 0.128);
		synchronizeVideoPreviewMedia(video, { source, sourceTimeSeconds: 0.064 }, 1, 'paused');
		assert.equal(video.currentTime, 0.05);
		synchronizeVideoPreviewMedia(video, { source, sourceTimeSeconds: 0.032 }, 1, 'stopped');
		assert.equal(video.currentTime, 0.01);
	} finally { unregisterVideoTimingIndex(source); }
});

test('paused Programme keeps its integer sample at the authored picture boundary', () => {
	const source = { id: 'exact-paused-boundary', contentSha256: 'c'.repeat(64) };
	registerVideoTimingIndex(source, {
		timescale: 90_000, frameCount: 4, presentationTicks: [0n, 72_000n, 75_000n, 84_000n],
		finalFrameDurationTicks: 3_000n, endTicks: 87_000n,
	});
	try {
		const clips = [
			{ timelineStartFrame: 4_800, durationFrames: 46_400, sourceInFrame: 0, sourceStartFrame: 0, sourceDurationFrames: 4 },
			{ timelineStartFrame: 4_800, durationFrames: 8_000, sourceInFrame: 1, sourceStartFrame: 1, sourceDurationFrames: 2 },
		];
		for (const [clip, boundary] of [[clips[0]!, 44_800], [clips[1]!, 6_800]] as const) {
			const targets = [boundary - 1, boundary, boundary + 1].map(timelineSample => {
				const video = media();
				const { sourceTimeSeconds } = mapVideoTimelineFrameToSource(clip, timelineSample, { source });
				synchronizeVideoPreviewMedia(video, { source, clip, timelineSample, sourceTimeSeconds }, 1, 'paused');
				return video.currentTime;
			});
			assert.equal(targets[0], .8 + (75_000 / 90_000 - .8) / 4);
			assert.deepEqual(targets.slice(1), Array(2).fill(75_000 / 90_000 + (84_000 / 90_000 - 75_000 / 90_000) / 4));
			const video = media();
			const { sourceTimeSeconds } = mapVideoTimelineFrameToSource(clip, boundary, { source });
			synchronizeVideoPreviewMedia(video, { source, clip, timelineSample: boundary, sourceTimeSeconds }, 1, 'playing');
			assert.equal(video.currentTime, sourceTimeSeconds);
			assert.equal(video.plays, 1);
		}
	} finally { unregisterVideoTimingIndex(source); }
});

test('paused Programme never seeks into a timing index from an earlier re-probe', () => {
	const video = media();
	const contentSha256 = 'f'.repeat(64);
	const previous = createVideoTimingAssetPublication(contentSha256, {
		timescale: 1_000, presentationTicks: [0n, 100n, 200n], finalFrameDurationTicks: 100n,
	});
	const current = createVideoTimingAssetPublication(contentSha256, {
		timescale: 1_000, presentationTicks: [0n, 140n, 200n], finalFrameDurationTicks: 100n,
	});
	const source = { id: 'reprobed-preview', contentSha256, timingAsset: current.reference };
	const entry = { source, sourceTimeSeconds: 0.16 };
	registerVideoTimingIndex(source, validateVideoTimingAssetBytes(previous.reference, previous.bytes));
	try {
		synchronizeVideoPreviewMedia(video, entry, 1, 'paused');
		assert.equal(video.currentTime, entry.sourceTimeSeconds);
		registerVideoTimingIndex(source, validateVideoTimingAssetBytes(current.reference, current.bytes));
		synchronizeVideoPreviewMedia(video, entry, 1, 'paused');
		assert.equal(video.currentTime, 0.14 + (0.2 - 0.14) / 4);
	} finally { unregisterVideoTimingIndex(source); }
});

test('continuous and paused programme ticks do not repeat already-applied media transport', () => {
	const video = { ...media(), paused: true,
		async play() { this.paused = false; this.plays++; }, pause() { this.paused = true; this.pauses++; } };
	for (let frame = 0; frame < 120; frame++) {
		video.currentTime = frame / 30;
		synchronizeVideoPreviewMedia(video, { sourceTimeSeconds: frame / 30 }, 1, 'playing');
	}
	assert.equal(video.paused, false);
	for (let frame = 0; frame < 120; frame++) {
		synchronizeVideoPreviewMedia(video, { sourceTimeSeconds: frame / 30, exactPresentation: true }, 1, 'playing');
	}
	assert.equal(video.paused, true);
	assert.equal(video.currentTime, 119 / 30);
	assert.deepEqual([video.plays, video.pauses], [1, 1]);
});

function media() {
	return { currentTime: 0, playbackRate: 1, pauses: 0, plays: 0,
		pause() { this.pauses += 1; }, async play() { this.plays += 1; } };
}
