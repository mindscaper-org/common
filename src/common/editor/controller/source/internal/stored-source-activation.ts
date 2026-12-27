/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ActivateStoredSourceOptions, SourceLifecycleServiceRuntime, SourceLifecycleSource } from './source-lifecycle-types.d.ts';
import { raceAbortableRead } from '../../../../foundation/abort-race.ts';
import { isUnsupportedNativeAudioBuffer } from '../../../source-pcm-contract.ts';
import { beginStoredWaveformCacheWrite } from './stored-waveform-cache-write.ts';

type ActivationRuntime<Buffer, Provider, Peaks, Metadata> = Pick<
	SourceLifecycleServiceRuntime<Buffer, never, Provider, Peaks, Metadata>,
	'SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES' | 'audioBufferChannels' | 'copy' | 'engine'
	| 'generateStoredWaveformPeaks' | 'generateWaveformPeaks' | 'peakCacheKey'
	| 'readStoredAudioBuffer' | 'sourceBuffers' | 'sourcePcmBytes' | 'sourcePeaks' | 'store'
> & {
	readonly registerStoredChunkProvider: (source: SourceLifecycleSource, metadata: Metadata | null | undefined) => Provider | null;
	readonly cacheSourceBuffer: (sourceId: string, buffer: Buffer) => unknown;
};

interface SourceActivationState {
	latest: symbol;
	publishedBy: symbol | undefined;
	pending: number;
}

const activeSources = new WeakMap<object, Map<string, SourceActivationState>>();

/** Keeps long source activation cancellable while PCM and waveform storage remain bounded. */
export async function activateStoredSourceWithProgress<Buffer, Provider, Peaks, Metadata>(
	runtime: ActivationRuntime<Buffer, Provider, Peaks, Metadata>,
	source: SourceLifecycleSource,
	metadata: Metadata | null | undefined,
	options: ActivateStoredSourceOptions<Buffer, Peaks>,
): Promise<Peaks> {
	options.signal?.throwIfAborted();
	const sources = activeSources.get(runtime.sourcePeaks) ?? new Map<string, SourceActivationState>();
	activeSources.set(runtime.sourcePeaks, sources);
	const owner = Symbol();
	const state = sources.get(source.id) ?? { latest: owner, publishedBy: undefined, pending: 0 };
	sources.set(source.id, state);
	state.latest = owner;
	state.pending++;
	try {
		return await completeStoredSourceActivation(runtime, source, metadata, options, state, owner);
	} finally {
		if (--state.pending === 0) sources.delete(source.id);
	}
}

async function completeStoredSourceActivation<Buffer, Provider, Peaks, Metadata>(
	runtime: ActivationRuntime<Buffer, Provider, Peaks, Metadata>,
	source: SourceLifecycleSource,
	metadata: Metadata | null | undefined,
	options: ActivateStoredSourceOptions<Buffer, Peaks>,
	state: SourceActivationState,
	owner: symbol,
): Promise<Peaks> {
	const { signal, onProgress, requireChunkStream = false } = options;
	const ownsSource = () => state.latest === owner;
	const provider = runtime.registerStoredChunkProvider(source, metadata);
	if (requireChunkStream && !provider) throw new Error(`Source ${source.id} requires a playable chunk provider.`);
	let peakBuffer: Buffer | null = options.buffer ?? null;
	if (provider && (options.peaks !== undefined || requireChunkStream
		|| runtime.sourcePcmBytes(source) > runtime.SHORT_SOURCE_AUDIO_BUFFER_MAX_BYTES)) {
		if (ownsSource()) runtime.sourceBuffers.delete(source.id);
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
			if (ownsSource()) runtime.sourceBuffers.delete(source.id);
		}
		signal?.throwIfAborted();
		if (peakBuffer && ownsSource()) runtime.cacheSourceBuffer(source.id, peakBuffer);
	}
	const peaks = options.peaks ?? await raceAbortableRead(() => peakBuffer
		? runtime.generateWaveformPeaks(runtime.audioBufferChannels(peakBuffer), runtime.copy, signal)
		: runtime.generateStoredWaveformPeaks(runtime.store, source, runtime.copy, {
			...(signal ? { signal } : {}), onProgress: (value) => {
				signal?.throwIfAborted();
				if (ownsSource()) onProgress?.(0.98 * value);
			},
		}), signal, 'immediate');
	signal?.throwIfAborted();
	if (!ownsSource()) return peaks;
	const write = options.persistPeaks === false ? null : beginStoredWaveformCacheWrite(
		runtime.store, runtime.peakCacheKey(source.id), peaks, signal,
	);
	let previous: { present: boolean; value: Peaks | undefined; publisher: symbol | undefined } | undefined;
	try {
		if (write) await write.saved;
		signal?.throwIfAborted();
		if (!ownsSource()) return peaks;
		previous = {
			present: runtime.sourcePeaks.has(source.id), value: runtime.sourcePeaks.get(source.id), publisher: state.publishedBy,
		};
		runtime.sourcePeaks.set(source.id, peaks);
		state.publishedBy = owner;
		onProgress?.(1);
		return peaks;
	} catch (error) {
		if (previous && state.publishedBy === owner
			&& runtime.sourcePeaks.has(source.id) && Object.is(runtime.sourcePeaks.get(source.id), peaks)) {
			if (previous.present) runtime.sourcePeaks.set(source.id, previous.value as Peaks);
			else runtime.sourcePeaks.delete(source.id);
			state.publishedBy = previous.publisher;
		}
		if (write) {
			try { await write.rollback(); }
			catch (cleanupError) {
				throw new AggregateError([error, cleanupError], 'Source activation and waveform cleanup both failed.', { cause: cleanupError });
			}
		}
		throw error;
	} finally {
		write?.release();
	}
}
