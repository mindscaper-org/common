/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortableRead } from '../../../../foundation/abort-race.ts';
import { loadOptionalWaveformPeaks, saveOptionalWaveformPeaks } from './optional-waveform-cache.ts';
import type { SourceLifecycleServiceRuntime, SourceLifecycleSource } from './source-lifecycle-types.d.ts';
import { isObjectValue } from '../../../../foundation/object-value.ts';

type ProjectSourceWaveformRuntime<Buffer, Peaks, Metadata> = Pick<
	SourceLifecycleServiceRuntime<Buffer, never, unknown, Peaks, Metadata>,
	'audioBufferChannels' | 'copy' | 'generateStoredWaveformPeaks' | 'generateWaveformPeaks'
	| 'legacyPeakCacheKey' | 'peakCacheKey' | 'sourcePeaks' | 'store' | 'waveformPeaksHaveRms'
>;

/** Finalize disposable waveform data while the project load still owns it. */
export async function finishProjectSourceWaveform<Buffer, Peaks, Metadata>(
	runtime: ProjectSourceWaveformRuntime<Buffer, Peaks, Metadata>,
	source: SourceLifecycleSource,
	buffer: Buffer | null,
	peaks: Peaks | null | undefined,
	signal?: AbortSignal,
): Promise<void> {
	const { audioBufferChannels, copy, generateStoredWaveformPeaks, generateWaveformPeaks, store } = runtime;
	let peaksReady = runtime.waveformPeaksHaveRms(peaks, source);
	if (!peaksReady) {
		const generated = await raceAbortableRead(() => buffer === null
			? generateStoredWaveformPeaks(store, source, copy, { signal })
			: loadOptionalWaveformPeaks(() => generateWaveformPeaks(audioBufferChannels(buffer), copy, signal)), signal);
		signal?.throwIfAborted();
		if (generated !== null) {
			await raceAbortableRead(() => saveOptionalWaveformPeaks(
				() => store.saveAnalysis(runtime.peakCacheKey(source.id), generated, { signal }),
			), signal);
			peaks = generated;
			peaksReady = true;
		}
	}
	if (peaksReady) {
		await raceAbortableRead(() => saveOptionalWaveformPeaks(
			() => store.deleteAnalysis?.(runtime.legacyPeakCacheKey(source.id)),
		), signal);
	}
	signal?.throwIfAborted();
	if (isObjectValue(peaks) && 'levels' in peaks && peaks.levels) {
		runtime.sourcePeaks.set(source.id, peaks);
	}
}
