/* SPDX-License-Identifier: AGPL-3.0-only */

import type { WaveformPcmProvider, WaveformPcmRange } from '../waveform-analysis.ts';

export function requireWaveformPcmGeometry(
	{ channelCount, chunkFrames }: Pick<WaveformPcmProvider, 'channelCount' | 'chunkFrames'>,
	{ startFrame, endFrame }: WaveformPcmRange,
	window: 'PCM' | 'peak',
): void {
	if (!Number.isSafeInteger(channelCount) || channelCount < 1 || channelCount > 1_024
		|| !Number.isSafeInteger(chunkFrames) || chunkFrames < 1) {
		throw new RangeError(`A waveform ${window} window requires valid provider geometry.`);
	}
	if (!Number.isSafeInteger(startFrame) || startFrame < 0 || !Number.isSafeInteger(endFrame) || endFrame < startFrame) {
		throw new RangeError(`A waveform ${window} window requires a safe frame range.`);
	}
	if (window === 'peak' && endFrame === startFrame) {
		throw new RangeError('A waveform peak window requires a positive safe frame range.');
	}
}

export function requireWaveformPcmChunkLength(
	channels: readonly Float32Array[],
	channelCount: number,
	window: 'PCM' | 'peak',
): number {
	const length = channels[0]?.length ?? 0;
	if (channels.length !== channelCount
		|| channels.some(channel => !(channel instanceof Float32Array) || channel.length !== length)) {
		throw new Error(`The waveform ${window} window received invalid PCM channels.`);
	}
	return length;
}
