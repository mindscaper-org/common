/* SPDX-License-Identifier: AGPL-3.0-only */

import { normalizeParametricEqEffectParams } from './first-party-effects/parametric-eq/definition.js';

const minimumCoreSampleRate = 8_000;

/** Immediate DSP preserves cycles per sample. The native transition clock stays separate. */
export function selectionParametricEqConfiguration(sampleRate: number, params: Readonly<Record<string, unknown>>) {
	if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate >= minimumCoreSampleRate) {
		return { sampleRate, params, frequencyScale: 1 };
	}
	const frequencyScale = 2 ** Math.ceil(Math.log2(minimumCoreSampleRate / sampleRate));
	const maximumFrequency = sampleRate * .49;
	const normalized = normalizeParametricEqEffectParams(params);
	const bands = normalized.bands.map((band: Readonly<{ frequency: number }>) => ({
		...band, frequency: Math.min(band.frequency, maximumFrequency) * frequencyScale,
	}));
	return {
		sampleRate: sampleRate * frequencyScale,
		params: { ...normalized, bands },
		frequencyScale,
	};
}
