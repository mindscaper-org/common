/* SPDX-License-Identifier: AGPL-3.0-only */

import type { WaveformPcmProvider, WaveformPcmRange } from '../waveform-analysis.ts';
import { isSafeIntegerInRange } from '../../../../foundation/safe-integer-range.ts';

export function requireWaveformPcmGeometry(
	{ channelCount, chunkFrames }: Pick<WaveformPcmProvider, 'channelCount' | 'chunkFrames'>,
	{ startFrame, endFrame }: WaveformPcmRange,
	window: 'PCM' | 'peak',
): void {
	if (!isSafeIntegerInRange(channelCount, 1, 1_024)
		|| !isSafeIntegerInRange(chunkFrames, 1)) {
		throw new RangeError(`A waveform ${window} window requires valid provider geometry.`);
	}
	if (!isSafeIntegerInRange(startFrame, 0) || !Number.isSafeInteger(endFrame) || endFrame < startFrame) {
		throw new RangeError(`A waveform ${window} window requires a safe frame range.`);
	}
	if (window === 'peak' && endFrame === startFrame) {
		throw new RangeError('A waveform peak window requires a positive safe frame range.');
	}
}

export function requireWaveformPcmChunk(
	channels: readonly Float32Array[],
	channelCount: number,
	requiredFrames: number,
	window: 'PCM' | 'peak',
): void {
	const length = channels[0]?.length ?? 0;
	if (channels.length !== channelCount
		|| channels.some(channel => !(channel instanceof Float32Array) || channel.length !== length)) {
		throw new Error(`The waveform ${window} window received invalid PCM channels.`);
	}
	if (length < requiredFrames) throw new Error(`The waveform ${window} window is incomplete.`);
}
