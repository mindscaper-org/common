/* SPDX-License-Identifier: AGPL-3.0-only */

import { amplitudeToDb, validateAnalysisChannels } from '../../../audio-spectrum.ts';
import { finishAnalysisStepsCooperatively } from '../../../analysis-processing-steps.ts';

export function measureContrastRms(channels: readonly Float32Array[], signal: AbortSignal) {
	return finishAnalysisStepsCooperatively(contrastRmsSteps(channels), signal);
}

function* contrastRmsSteps(channels: readonly Float32Array[]) {
	validateAnalysisChannels(channels);
	const frames = channels[0]!.length;
	const stepFrames = Math.max(1, Math.floor(16_384 / channels.length));
	let squareSum = 0;
	// Match the generic meter's frame-major sum over every rendered plane.
	for (let start = 0; start < frames; start += stepFrames) {
		const end = Math.min(frames, start + stepFrames);
		for (let frame = start; frame < end; frame++) {
			for (const channel of channels) {
				const sample = channel[frame]!;
				if (!Number.isFinite(sample)) throw new RangeError('PCM samples must be finite.');
				squareSum += sample * sample;
			}
		}
		yield;
	}
	const rmsAmplitude = frames ? Math.sqrt(squareSum / (frames * channels.length)) : 0;
	return { rmsAmplitude, rmsDbfs: amplitudeToDb(rmsAmplitude) };
}
