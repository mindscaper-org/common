/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ActivateStoredSourceOptions, SourceLifecycleServiceRuntime, SourceLifecycleSource } from './source-lifecycle-types.d.ts';
import { raceAbortableRead } from '../../../../foundation/abort-race.ts';
import { isUnsupportedNativeAudioBuffer } from '../../../source-pcm-contract.ts';
import { saveOptionalWaveformPeaks } from './optional-waveform-cache.ts';

type ActivationRuntime<Buffer, Provider, Peaks, Metadata> = Pick<
	SourceLifecycleServiceRuntime<Buffer, never, Provider, Peaks, Metadata>,
	'SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES' | 'audioBufferChannels' | 'copy' | 'engine'
	| 'generateStoredWaveformPeaks' | 'generateWaveformPeaks' | 'peakCacheKey'
	| 'readStoredAudioBuffer' | 'sourceBuffers' | 'sourcePcmBytes' | 'sourcePeaks' | 'store'
> & {
	readonly registerStoredChunkProvider: (source: SourceLifecycleSource, metadata: Metadata | null | undefined) => Provider | null;
	readonly cacheSourceBuffer: (sourceId: string, buffer: Buffer) => unknown;
};

/** Keeps long source activation cancellable while PCM and waveform storage remain bounded. */
export async function activateStoredSourceWithProgress<Buffer, Provider, Peaks, Metadata>(
	runtime: ActivationRuntime<Buffer, Provider, Peaks, Metadata>,
	source: SourceLifecycleSource,
	metadata: Metadata | null | undefined,
	options: ActivateStoredSourceOptions<Buffer, Peaks>,
): Promise<Peaks> {
	const { signal, onProgress, requireChunkStream = false } = options;
	signal?.throwIfAborted();
	const provider = runtime.registerStoredChunkProvider(source, metadata);
	if (requireChunkStream && !provider) throw new Error(`Source ${source.id} requires a playable chunk provider.`);
	let peakBuffer: Buffer | null = options.buffer ?? null;
	if (provider && (options.peaks !== undefined || requireChunkStream
		|| runtime.sourcePcmBytes(source) > runtime.SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES)) {
		runtime.sourceBuffers.delete(source.id);
	} else {
		const context = peakBuffer ? null : await raceAbortableRead(
			() => runtime.engine.getAudioContext!({ resume: false }), signal, 'immediate',
		);
		signal?.throwIfAborted();
		try {
			peakBuffer ||= await raceAbortableRead(
				() => runtime.readStoredAudioBuffer(runtime.store, source, context), signal, 'immediate',
			);
	} catch (error) {
			signal?.throwIfAborted();
			if (!provider || !isUnsupportedNativeAudioBuffer(error)) throw error;
			runtime.sourceBuffers.delete(source.id);
		}
		signal?.throwIfAborted();
		if (peakBuffer) runtime.cacheSourceBuffer(source.id, peakBuffer);
	}
	const peaks = options.peaks ?? await raceAbortableRead(() => peakBuffer
		? runtime.generateWaveformPeaks(runtime.audioBufferChannels(peakBuffer), runtime.copy, signal)
		: runtime.generateStoredWaveformPeaks(runtime.store, source, runtime.copy, {
			...(signal ? { signal } : {}), onProgress: (value) => { signal?.throwIfAborted(); onProgress?.(0.98 * value); },
		}), signal, 'immediate');
	signal?.throwIfAborted();
	const peakKey = runtime.peakCacheKey(source.id);
	let saved = false;
	let previous: { present: boolean; value: Peaks | undefined } | undefined;
	try {
		if (options.persistPeaks !== false) saved = await saveOptionalWaveformPeaks(() => runtime.store.saveAnalysis(peakKey, peaks));
		signal?.throwIfAborted();
		previous = { present: runtime.sourcePeaks.has(source.id), value: runtime.sourcePeaks.get(source.id) };
		runtime.sourcePeaks.set(source.id, peaks);
		onProgress?.(1);
		return peaks;
	} catch (error) {
		if (previous && runtime.sourcePeaks.has(source.id) && Object.is(runtime.sourcePeaks.get(source.id), peaks)) {
			if (previous.present) runtime.sourcePeaks.set(source.id, previous.value as Peaks);
			else runtime.sourcePeaks.delete(source.id);
		}
		if (saved) {
			try { await runtime.store.deleteAnalysis!(peakKey); }
			catch (cleanupError) {
				throw new AggregateError([error, cleanupError], 'Source activation and waveform cleanup both failed.', { cause: cleanupError });
			}
		}
		throw error;
	}
}
