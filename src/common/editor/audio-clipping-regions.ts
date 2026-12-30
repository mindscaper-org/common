/* SPDX-License-Identifier: AGPL-3.0-only */

import { validateAnalysisChannels } from './audio-spectrum.ts';
import { finishAnalysisSteps } from './analysis-processing-steps.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

// Include the positive signed PCM16 endpoint, matching Audacity's MAX_AUDIO.
export const AUDIO_CLIPPING_FULL_SCALE_THRESHOLD = 1 - 1 / 32_768;
const SAMPLES_PER_STEP = 65_536;

interface ClippingOptions {
	readonly threshold?: number;
	readonly minimumConsecutiveSamples?: number;
}

export interface AudioClippingRegion {
	readonly startFrame: number;
	readonly endFrame: number;
	readonly frameCount: number;
	readonly clippedSamples: number;
	readonly peakAmplitude: number;
}

/** Admit consecutive runs per channel, then report their linked time ranges. */
export function findAudioClippingRegions(channels: readonly Float32Array[], options: ClippingOptions = {}): readonly AudioClippingRegion[] {
	return finishAnalysisSteps(audioClippingRegionSteps(channels, options));
}

export function* audioClippingRegionSteps(channels: readonly Float32Array[], options: ClippingOptions = {}): Generator<void, readonly AudioClippingRegion[]> {
	validateAnalysisChannels(channels);
	const threshold = Number(options.threshold ?? AUDIO_CLIPPING_FULL_SCALE_THRESHOLD);
	const minimumConsecutiveSamples = Number(options.minimumConsecutiveSamples ?? 3);
	if (!Number.isFinite(threshold) || threshold <= 0) throw new RangeError('Clipping threshold must be positive.');
	if (!isSafeIntegerInRange(minimumConsecutiveSamples, 1)) {
		throw new RangeError('Minimum consecutive clipping samples must be positive.');
	}
	if (channels.length === 1) return yield* monoClippingRegionSteps(channels[0]!, threshold, minimumConsecutiveSamples);
	const frameCount = channels[0]!.length;
	// One byte per rendered frame bounds the union independently of how many
	// overlapping channel runs qualify, without allocating an object per run.
	let covered: Uint8Array | undefined;
	for (const channel of channels) {
		let start = -1;
		for (let frame = 0; frame <= frameCount; frame++) {
			if (frame && frame % SAMPLES_PER_STEP === 0) yield;
			if (frame < frameCount && Math.abs(channel[frame]!) >= threshold) {
				if (start < 0) start = frame;
			} else if (start >= 0) {
				if (frame - start >= minimumConsecutiveSamples) {
					covered ??= new Uint8Array(frameCount);
					for (let block = start; block < frame; block += SAMPLES_PER_STEP) {
						covered.fill(1, block, Math.min(block + SAMPLES_PER_STEP, frame));
						if (block + SAMPLES_PER_STEP < frame) yield;
					}
				}
				start = -1;
			}
		}
	}
	if (!covered) return Object.freeze([]);
	const regions: AudioClippingRegion[] = [];
	let start = -1;
	let peakAmplitude = 0;
	let clippedSamples = 0;
	const framesPerStep = Math.max(1, Math.floor(SAMPLES_PER_STEP / channels.length));
	for (let frame = 0; frame <= frameCount; frame++) {
		if (frame && frame % framesPerStep === 0) yield;
		if (covered[frame]) {
			if (start < 0) start = frame;
			for (const channel of channels) {
				const amplitude = Math.abs(channel[frame]!);
				peakAmplitude = Math.max(peakAmplitude, amplitude);
				if (amplitude >= threshold) clippedSamples++;
			}
		} else if (start >= 0) {
			regions.push(Object.freeze({ startFrame: start, endFrame: frame,
				frameCount: frame - start, clippedSamples, peakAmplitude }));
			start = -1;
			peakAmplitude = 0;
			clippedSamples = 0;
		}
	}
	return Object.freeze(regions);
}

function* monoClippingRegionSteps(channel: Float32Array, threshold: number, minimum: number): Generator<void, readonly AudioClippingRegion[]> {
	const regions: AudioClippingRegion[] = [];
	let startFrame = -1, peakAmplitude = 0;
	for (let frame = 0; frame <= channel.length; frame++) {
		if (frame && frame % SAMPLES_PER_STEP === 0) yield;
		const amplitude = frame < channel.length ? Math.abs(channel[frame]!) : 0;
		if (amplitude >= threshold) {
			if (startFrame < 0) startFrame = frame;
			peakAmplitude = Math.max(peakAmplitude, amplitude);
		} else if (startFrame >= 0) {
			const frameCount = frame - startFrame;
			if (frameCount >= minimum) regions.push(Object.freeze({
				startFrame, endFrame: frame, frameCount, clippedSamples: frameCount, peakAmplitude,
			}));
			startFrame = -1;
			peakAmplitude = 0;
		}
	}
	return Object.freeze(regions);
}
