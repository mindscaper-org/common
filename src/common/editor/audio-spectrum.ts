/* SPDX-License-Identifier: AGPL-3.0-only */

import { fftRadixTwoFloat64V1 } from './assistance/internal/radix-two-fft-v1.ts';
import { finishAnalysisSteps } from './analysis-processing-steps.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';
import { clamp } from '../foundation/number-clamp.ts';
import { finiteNumberOr } from '../foundation/scalar-admission.ts';

export const ANALYSIS_FLOOR_DB = -120;

// Twelve accepted powers of two occupy less than one MiB in total.
interface HannWindow { readonly samples: Float64Array; readonly sum: number }
const hannWindows = new Map<number, HannWindow>();
const nativeSampleLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Float32Array.prototype) as object, 'length',
)!.get as (this: Float32Array) => number;
interface SpectrumWorkspace {
	readonly real: Float64Array;
	readonly imaginary: Float64Array;
	readonly powers: Float64Array;
	busy: boolean;
}
// One private workspace per accepted geometry, less than 3 MiB in total.
const workspaces = new Map<number, SpectrumWorkspace>();
function acquireWorkspace(size: number) {
	const existing = workspaces.get(size);
	if (existing && !existing.busy) { existing.busy = true; existing.powers.fill(0); return existing; }
	const workspace = { real: new Float64Array(size), imaginary: new Float64Array(size), powers: new Float64Array(size / 2 + 1), busy: true };
	if (!existing) workspaces.set(size, workspace);
	return workspace;
}
function hannWindow(size: number) {
	const existing = hannWindows.get(size);
	if (existing) return existing;
	let sum = 0;
	const samples = Float64Array.from({ length: size }, (_, index) => {
		const weight = hannWeight(index, size);
		sum += weight;
		return weight;
	});
	const window = Object.freeze({ samples, sum });
	hannWindows.set(size, window);
	return window;
}

function hannWeight(index: number, size: number) {
	return size < 3 ? 1 : 0.5 - 0.5 * Math.cos(2 * Math.PI * index / (size - 1));
}

export function amplitudeToDb(amplitude: number) {
	return amplitude > 0 ? Math.max(ANALYSIS_FLOOR_DB, 20 * Math.log10(amplitude)) : ANALYSIS_FLOOR_DB;
}

/** Windowed radix-2 spectrum shared by Plot Spectrum and spectral selection gestures. */
export function calculateAudioSpectrum(
	channels: readonly Float32Array[], sampleRate: number, options: Readonly<{ size?: number; offsetFrame?: number; average?: boolean }> = {},
) {
	return finishAnalysisSteps(audioSpectrumSteps(channels, sampleRate, options));
}

export function* audioSpectrumSteps(
	channels: readonly Float32Array[], sampleRate: number, options: Readonly<{ size?: number; offsetFrame?: number; average?: boolean }> = {},
) {
	validateAnalysisChannels(channels);
	if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError('Spectrum sample rate must be positive.');
	const requestedSize = Number(options.size ?? 2_048);
	if (!isSafeIntegerInRange(requestedSize, 32, 65_536) || (requestedSize & (requestedSize - 1))) {
		throw new RangeError('Spectrum size must be a power of two from 32 through 65536.');
	}
	const frameCount = channels[0]?.length ?? 0;
	const offset = clamp(Number(options.offsetFrame) || 0, 0, frameCount);
	const workspace = acquireWorkspace(requestedSize);
	const { real, imaginary, powers } = workspace;
	try {
	// Pad the FFT after tapering the observed audio. A full-sized taper would
	// sample only its quiet leading edge when the selection is much shorter.
	const observedFrames = clamp(Math.floor(frameCount - offset), 0, requestedSize);
	const window = observedFrames === requestedSize ? hannWindow(requestedSize) : null;
	const windowSum = window?.sum ?? (observedFrames < 3 ? Math.max(1, observedFrames) : (observedFrames - 1) / 2);
	const hop = requestedSize / 2;
	const completeWindows = Math.max(1, Math.floor((frameCount - offset - requestedSize) / hop) + 1);
	const finalStart = Math.max(offset, frameCount - requestedSize);
	const includeEnding = Boolean(options.average) && finalStart > offset + (completeWindows - 1) * hop;
	const windowCount = options.average ? completeWindows + Number(includeEnding) : 1;
	for (let block = 0; block < windowCount; block += 1) {
		const start = includeEnding && block === completeWindows ? finalStart : offset + block * hop;
		for (const channel of channels) {
			const nativeLength = ArrayBuffer.isView(channel) && nativeSampleLength.call(channel) === frameCount;
			const sourceFrames = Number.isInteger(start) && nativeLength ? Math.min(observedFrames, frameCount - start) : observedFrames;
			let hasSignal = false;
			for (let index = 0; index < sourceFrames; index += 1) {
				const value = channel[start + index] ?? 0;
				const sample = finiteNumberOr(value, 0) * (window?.samples[index] ?? hannWeight(index, observedFrames));
				real[index] = sample;
				hasSignal ||= sample !== 0;
			}
			// A silent window still counts in the average and reaches the cancellation yield.
			if (hasSignal) {
				real.fill(0, sourceFrames);
				imaginary.fill(0);
				fftRadixTwoFloat64V1(real, imaginary, false);
				for (let index = 0; index < powers.length; index += 1) {
					powers[index] = powers[index] + real[index] ** 2 + imaginary[index] ** 2;
				}
			}
			yield;
		}
	}
	const bins = Array.from({ length: requestedSize / 2 + 1 }, (_, index) => {
		const oneSidedScale = index === 0 || index === requestedSize / 2 ? 1 : 2;
		const amplitude = Math.sqrt(powers[index] / (channels.length * windowCount)) * oneSidedScale / windowSum;
		return Object.freeze({ frequency: index * sampleRate / requestedSize, amplitude, db: amplitudeToDb(amplitude) });
	});
	return Object.freeze({ sampleRate, size: requestedSize, bins: Object.freeze(bins) });
	} finally { workspace.busy = false; }
}

export function validateAnalysisChannels(channels: unknown): asserts channels is readonly Float32Array[] {
	if (!Array.isArray(channels) || !channels.length || channels.some((channel: unknown) => !(channel instanceof Float32Array))) {
		throw new TypeError('Planar Float32 audio channels are required.');
	}
	const arrays = channels as readonly Float32Array[];
	if (arrays.some(channel => channel.length !== arrays[0]?.length)) throw new RangeError('Audio channels must have equal lengths.');
}
