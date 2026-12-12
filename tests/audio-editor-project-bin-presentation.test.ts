import assert from 'node:assert/strict';
import test from 'node:test';

import {
	formatProjectBinDuration,
	formatProjectBinSource,
	projectBinPeakRanges,
} from '../src/common/editor/ui/workspace/project-bin-model.ts';

test('project-bin duration carries rounded seconds into the next minute', () => {
	assert.equal(formatProjectBinDuration(5_996, 100, 'en-US'), '1:00.0');
	assert.equal(formatProjectBinDuration(3_599_960, 1_000, 'en-US'), '60:00.0');
});

void test('Project Bin durations use the same numbering system on both sides of the separator', () => {
	assert.equal(formatProjectBinDuration(6_500, 100, 'ar-EG'), '١:٠٥٫٠');
});

void test('Project Bin recognizes image media by its MIME type when the original format is missing', () => {
	assert.equal(formatProjectBinSource({ kind: 'image', mimeType: 'image/png', width: 2, height: 1 }, {}), 'PNG · 2×1');
});

void test('Project Bin media details omit missing channel counts and dangling separators', () => {
	const copy = { projectBinChannels: '{count} channels' };
	assert.equal(formatProjectBinSource({ kind: 'audio', mimeType: 'audio/wav' }, copy), 'WAV');
	assert.equal(formatProjectBinSource({ kind: 'video', mimeType: 'video/mp4' }, copy), 'MP4');
});

test('project-bin waveform fallback preserves opposite-polarity stereo peaks', () => {
	const channels = [new Float32Array([1, 0, -1]), new Float32Array([-1, 0, 1])];
	const ranges = projectBinPeakRanges({
		buffer: {
			length: 3,
			numberOfChannels: channels.length,
			getChannelData: (channel) => channels[channel],
		},
	}, { id: 'stereo', sourceDurationFrames: 3 }, 3);

	assert.deepEqual(ranges, [
		{ minimum: -1, maximum: 1 },
		{ minimum: 0, maximum: 0 },
		{ minimum: -1, maximum: 1 },
	]);
});

void test('Project Bin uses live PCM when stored waveform peaks end before the clip', () => {
	const visual = { peaks: { levels: [{ blockSize: 1, channels: [{ minimums: [0.5], maximums: [0.5] }] }] },
		buffer: { length: 3, numberOfChannels: 1, getChannelData: () => [0.5, 0.125, 0.75] } };
	const clip = { id: 'later', sourceStartFrame: 2, sourceDurationFrames: 1 };
	assert.deepEqual(projectBinPeakRanges(visual, clip, 10), [{ minimum: 0.75, maximum: 0.75 }]);
	assert.deepEqual(projectBinPeakRanges(visual, { ...clip, sourceStartFrame: 3 }, 10), []);
});
