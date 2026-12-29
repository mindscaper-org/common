/* SPDX-License-Identifier: AGPL-3.0-only */

import { audioSpectrumSteps } from './audio-spectrum.ts';
import { AUDIO_CLIPPING_FULL_SCALE_THRESHOLD, audioClippingRegionSteps } from './audio-clipping-regions.ts';
import { finishAnalysisSteps } from './analysis-processing-steps.ts';
import { clamp as clampNumber } from '../foundation/number-clamp.ts';
interface AnalysisRange { readonly startFrame: number; readonly endFrame: number }

export function spectrumReport(
	scope: string,
	range: AnalysisRange,
	channels: Float32Array[],
	sampleRate: number,
	options: Record<string, unknown>,
) {
	return finishAnalysisSteps(spectrumReportSteps(scope, range, channels, sampleRate, options));
}

export function* spectrumReportSteps(
	scope: string,
	range: AnalysisRange,
	channels: Float32Array[],
	sampleRate: number,
	options: Record<string, unknown>,
) {
	const size = normalizeSpectrumSize(options.size);
	const spectrum = yield* audioSpectrumSteps(channels, sampleRate, { size, average: true });
	type SpectrumBin = (typeof spectrum.bins)[number];
	const peak = spectrum.bins.reduce<SpectrumBin | null>(
		(best, bin) => bin.amplitude > (best?.amplitude ?? 0) ? bin : best,
		null,
	);
	return Object.freeze({ type: 'spectrum', scope, ...range, sampleRate: spectrum.sampleRate, size: spectrum.size, bins: spectrum.bins, peak });
}

export function clippingReport(
	scope: string,
	range: AnalysisRange,
	channels: Float32Array[],
	options: Record<string, unknown>,
) {
	return finishAnalysisSteps(clippingReportSteps(scope, range, channels, options));
}

export function* clippingReportSteps(
	scope: string,
	range: AnalysisRange,
	channels: Float32Array[],
	options: Record<string, unknown>,
) {
	const threshold = Number(options.threshold ?? AUDIO_CLIPPING_FULL_SCALE_THRESHOLD);
	const minimumConsecutiveSamples = Number(options.minimumConsecutiveSamples ?? 3);
	const detected = yield* audioClippingRegionSteps(channels, { threshold, minimumConsecutiveSamples });
	const regions = [];
	let clippedSamples = 0;
	for (const region of detected) {
		clippedSamples += region.clippedSamples;
		regions.push(Object.freeze({
			...region,
			startFrame: region.startFrame + range.startFrame,
			endFrame: region.endFrame + range.startFrame,
		}));
		if (regions.length % 4_096 === 0) yield;
	}
	return Object.freeze({
		type: 'clipping',
		scope,
		...range,
		threshold,
		minimumConsecutiveSamples,
		regions: Object.freeze(regions),
		regionCount: regions.length,
		clippedSamples,
	});
}

export function normalizeSpectrumSize(value: unknown): number {
	const requested = clampNumber(Math.round(Number(value) || 2_048), 32, 65_536);
	return 2 ** Math.round(Math.log2(requested));
}
