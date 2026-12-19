/* SPDX-License-Identifier: AGPL-3.0-only */

import { designParametricEqWasmConfiguration } from './parametric-eq/wasm-runtime.js';

const minimumCoreSampleRate = 8_000;

/** Rate-independent output gain can use the minimum core rate on low-clock PCM. */
export function selectionParametricEqCoreRate(sampleRate: number, params: unknown): number {
	if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate >= minimumCoreSampleRate) return sampleRate;
	const configuration = designParametricEqWasmConfiguration(params, minimumCoreSampleRate);
	return configuration.sections.every((section) => !section.bandWet) ? minimumCoreSampleRate : sampleRate;
}
