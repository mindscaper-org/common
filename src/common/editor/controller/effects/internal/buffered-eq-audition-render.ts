/* SPDX-License-Identifier: AGPL-3.0-only */

import { assertAudacityEffectOutput } from '../../../audacity-effects/contracts.js';
import type { EffectTarget } from '../effect-selection-service.ts';
import { mixNyquistPreviewChannels } from './nyquist/nyquist-audio.ts';
import type { EffectWorkerRunOptions, SelectionEffectWorkerRequest, SelectionEffectWorkerResult } from './selection-effect-worker-service.ts';

export interface BufferedEqTarget {
	readonly channels: Float32Array[];
	readonly beforeChannels?: Float32Array[];
	readonly readBeforeChannels?: (signal: AbortSignal) => Promise<Float32Array[]>;
	readonly offset: number;
}

/** Source Editor selections can change independently of the project snapshot. */
export function bufferedEqSelectionKey(targets: readonly EffectTarget[]): string {
	return JSON.stringify(targets.map(({ track, sourceId, sourceClipId, clipIds, startFrame, endFrame, channelCount }) =>
		[track.id, sourceId, sourceClipId, clipIds, startFrame, endFrame, channelCount]));
}

export async function renderBufferedEqAudition(options: Readonly<{
	targets: readonly BufferedEqTarget[];
	worker: (request: SelectionEffectWorkerRequest, options: EffectWorkerRunOptions) => Promise<SelectionEffectWorkerResult>;
	bandId: string;
	params: Readonly<Record<string, unknown>>;
	sampleRate: number;
	frames: number;
	signal: AbortSignal;
}>): Promise<Float32Array[]> {
	const result: Float32Array[][] = [];
	for (const { channels, beforeChannels, readBeforeChannels } of options.targets) {
		options.signal.throwIfAborted();
		const before = readBeforeChannels ? await readBeforeChannels(options.signal) : beforeChannels;
		options.signal.throwIfAborted();
		const rendered = await options.worker({
			operation: 'audition-eq', effectType: 'eq', auditionBandId: options.bandId,
			channels, sampleRate: options.sampleRate, params: options.params, context: { beforeChannels: before },
		}, { signal: options.signal });
		options.signal.throwIfAborted();
		result.push(assertAudacityEffectOutput(rendered.channels));
	}
	return mixNyquistPreviewChannels(result, options.frames, options.targets.map(target => target.offset));
}
