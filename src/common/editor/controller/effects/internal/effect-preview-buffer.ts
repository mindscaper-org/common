/* SPDX-License-Identifier: AGPL-3.0-only */

import { isUnsupportedNativeAudioBuffer } from '../../../source-pcm-contract.ts';
import { scaleSampleFrame } from '../../../timeline-time.ts';
import { resampleChannelsWindowedSinc } from '../../source/source-audio.ts';
import type { SelectionEffectPreviewRuntime } from './effect-preview-service.ts';
import { isSafeIntegerInRange } from '../../../../foundation/safe-integer-range.ts';

export type AuditionConversion = { playbackRate: number };
type NativeAuditionBuffer = { buffer: AudioBuffer } | AuditionConversion;

export async function tryNativeAuditionBuffer(
	channels: Float32Array[],
	sampleRate: number,
	context: BaseAudioContext,
	runtime: SelectionEffectPreviewRuntime,
): Promise<NativeAuditionBuffer> {
	const { bufferFromChannels, copy } = runtime;
	try {
		return { buffer: await bufferFromChannels(channels, sampleRate, context, copy) };
	} catch (error) {
		const playbackRate: unknown = context.sampleRate;
		if (!isUnsupportedNativeAudioBuffer(error) || typeof playbackRate !== 'number'
			|| !isSafeIntegerInRange(playbackRate, 1) || playbackRate === sampleRate) throw error;
		return { playbackRate };
	}
}

export async function bufferForAudition(
	native: NativeAuditionBuffer,
	channels: Float32Array[],
	sampleRate: number,
	context: BaseAudioContext,
	runtime: SelectionEffectPreviewRuntime,
	requireCurrent: () => void,
): Promise<AudioBuffer> {
	if ('buffer' in native) return native.buffer;
	requireCurrent();
	const { bufferFromChannels, copy } = runtime;
	const { playbackRate } = native;
	const frames = Math.max(1, scaleSampleFrame(channels[0]!.length, sampleRate, playbackRate, 'point'));
	const auditionBytes = frames * channels.length * Float32Array.BYTES_PER_ELEMENT;
	if (auditionBytes * 2 > Number(runtime.AUDACITY_EFFECT_PEAK_MEMORY_LIMIT_BYTES)) throw runtime.audacityEffectMemoryError(copy);
	const converted = resampleChannelsWindowedSinc(channels, sampleRate, playbackRate, frames);
	return await bufferFromChannels(converted, playbackRate, context, copy);
}

export function playbackBufferAllowance(buffer: AudioBuffer): number {
	return 4 * buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
}

export function startableBufferSource(context: AudioContext, buffer: AudioBuffer, destination: AudioNode): AudioBufferSourceNode {
	const source = context.createBufferSource();
	source.buffer = buffer;
	source.connect(destination);
	return source;
}
