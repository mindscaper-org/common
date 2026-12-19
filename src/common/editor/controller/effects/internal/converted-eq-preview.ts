/* SPDX-License-Identifier: AGPL-3.0-only */

import type { EngineParametricEqPreview } from '../../../engine/public-api.ts';
import { normalizeParametricEqParams } from '../../../parametric-eq/parameters.js';
import { designParametricEqWasmConfiguration } from '../../../parametric-eq/wasm-runtime.js';
import { createEqBufferSource, createEqPreviewPlayback, retireEqPreviewSource, type EqPreviewSource } from './buffered-eq-preview.ts';

type EqParams = ReturnType<typeof normalizeParametricEqParams>;
type PreviewParams = Parameters<EngineParametricEqPreview['configure']>[0];

interface ConvertedEqPreviewOptions {
	readonly context: AudioContext;
	readonly destination: AudioNode;
	readonly dryBuffer: AudioBuffer;
	readonly initial: EngineParametricEqPreview;
	readonly params: EqParams;
	readonly isCurrent: () => boolean;
	readonly prepareLive: (params: EqParams) => Promise<EngineParametricEqPreview | null>;
	readonly renderBand: (params: EqParams, bandId: string, signal: AbortSignal) => Promise<AudioBuffer>;
	readonly cancelPreview: () => void;
	readonly publish: () => void;
}

/** Gain has the same response at the source and converted listening rates. */
export function eqSupportsPlaybackConversion(params: unknown): boolean {
	return designParametricEqWasmConfiguration(params, 8_000).sections.every(section => !section.bandWet);
}

export function createConvertedEqPreview(options: ConvertedEqPreviewOptions) {
	const { context, destination, dryBuffer } = options;
	let fullParams = normalizeParametricEqParams(options.params);
	const playback = createEqPreviewPlayback({
		context, duration: dryBuffer.duration, isCurrent: options.isCurrent, publish: options.publish,
		hasBand: id => fullParams.bands.some((band: { id: string }) => band.id === id),
		createInitialSource: () => options.initial,
		prepareFullSource: async signal => {
			const requestedParams = fullParams;
			const live = await options.prepareLive(requestedParams);
			if (live) {
				if (signal.aborted || !options.isCurrent()) return live;
				if (live.source.context !== context) {
					retireEqPreviewSource(live);
					options.cancelPreview();
					return null;
				}
				if (requestedParams === fullParams || live.configure(fullParams) !== false) return live;
				retireEqPreviewSource(live);
			}
			signal.throwIfAborted();
			return createGainOnlySource(context, destination, dryBuffer, fullParams);
		},
		prepareBandSource: async (id, signal) => {
			const native = await options.renderBand(fullParams, id, signal);
			signal.throwIfAborted();
			return createEqBufferSource(context, destination, native);
		},
	});
	const configure = playback.configure;
	return Object.assign(playback, {
		configure(next: PreviewParams) {
			const nextParams = normalizeParametricEqParams(next);
			const bandsChanged = JSON.stringify(nextParams.bands) !== JSON.stringify(fullParams.bands);
			if (!eqSupportsPlaybackConversion(nextParams) || (bandsChanged && playback.bufferedAuditionBandId !== null)) {
				options.cancelPreview();
				return false;
			}
			if (bandsChanged) playback.cancelPending();
			fullParams = nextParams;
			return playback.bufferedAuditionBandId !== null || configure(fullParams);
		},
	});
}

/** If the host loses its worklet capability, plain gain can still finish Preview. */
function createGainOnlySource(context: AudioContext, destination: AudioNode, buffer: AudioBuffer, params: EqParams): EqPreviewSource {
	const gain = context.createGain();
	const source = createEqBufferSource(context, gain, buffer);
	gain.connect(destination);
	const configure = (next: PreviewParams) => {
		gain.gain.value = 10 ** (Number(next.outputGain) / 20);
		return 1;
	};
	configure(params);
	return {
		get onended() { return source.onended; },
		set onended(listener) { source.onended = listener; },
		start: (when, offset) => source.start(when, offset),
		stop: when => source.stop(when),
		configure,
		disconnect() { source.disconnect(); gain.disconnect(); },
	};
}
