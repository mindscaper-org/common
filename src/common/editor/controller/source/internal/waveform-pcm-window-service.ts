/* SPDX-License-Identifier: AGPL-3.0-only */

import { isUnboundInterchangeAudioSource } from '../../../audio-media-kind.ts';
import { raceAbortableRead } from '../../../../foundation/abort-race.ts';
import { isMidiClip } from '../../../midi-model.ts';
import {
	audioWarpMinimumSourceSpanPerColumn,
	audioWarpSourceWindowRange,
	type AudioWarpRuntimeClip,
	type AudioWarpRuntimeProject,
} from '../../../audio-warp-runtime.ts';
import { isRetiredSourceReadError } from '../source-audio.ts';
import { requestCachedWaveformPeakWindow } from './waveform-peak-window-cache.ts';
import type { WaveformPcmWindowCache } from './waveform-pcm-window-cache.ts';
import { createWaveformSourceProviderLoader } from './waveform-source-provider.ts';
import {
	isAudioWarpRuntimeClip,
	isAudioWarpRuntimeProject,
} from './waveform-window-warp-validation.ts';
import {
	requireWaveformSourceFrameCount,
	resolveWaveformPcmSourcePadding,
	resolveWaveformPcmWindowRequest,
	resolveWaveformPeakPixelWidth,
	waveformPcmWindowForVisibleRange,
	type WaveformPcmWindowRequest,
} from './waveform-pcm-window-request.ts';
import type {
	SourceLifecycleClip,
	SourceLifecycleProject,
	SourceLifecycleServiceRuntime,
	SourceLifecycleSource,
	SourceLifecycleWaveformPeakRequest,
	SourceLifecycleWaveformPeakWindow,
	SourceLifecycleWaveformPcmRequest,
	SourceLifecycleWaveformPcmWindow,
} from './source-lifecycle-types.d.ts';


/** Own bounded PCM reads and the ordinary waveform's oversized peak fallback. */
export function createWaveformPcmWindowRequester<
	Buffer,
	Project extends SourceLifecycleProject,
	Provider,
	Peaks,
	Metadata,
>(
	runtime: SourceLifecycleServiceRuntime<Buffer, Project, Provider, Peaks, Metadata> & {
		readonly clipWaveformPcmWindows: WaveformPcmWindowCache;
	},
	registerStoredChunkProvider: (
		source: SourceLifecycleSource,
		metadata: Metadata | null | undefined,
	) => Provider | null,
) {
	const {
		MAXIMUM_WAVEFORM_PCM_WINDOW_ENTRIES, MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES,
		audioBufferChannels, clipSourceWindowRange,
		clipWaveformPeakRequests = new Map<string, SourceLifecycleWaveformPeakRequest>(),
		clipWaveformPeakWindows = new Map<string, SourceLifecycleWaveformPeakWindow>(),
		clipWaveformPcmRequests, clipWaveformPcmWindows,
		findClip, findSource, getProject, publishDocumentSnapshot,
		readWaveformPeakWindow, readWaveformPcmWindow,
		sourceBuffers, sourceChunkProviders, waveformPcmWindowContains,
	} = runtime;
	const loadWaveformProvider = createWaveformSourceProviderLoader(runtime, registerStoredChunkProvider);

	function releasePcmViewport(clipId: string): void {
		const previous = clipWaveformPcmRequests.get(clipId);
		if (!previous?.viewport) return;
		clipWaveformPcmRequests.delete(clipId);
		previous.abort();
	}

	async function requestWaveformPcmWindow(
		clipId: string,
		options: WaveformPcmWindowRequest = {},
	): Promise<SourceLifecycleWaveformPcmWindow | SourceLifecycleWaveformPeakWindow | null> {
		if (options.releaseViewport) {
			clipWaveformPeakRequests.get(clipId)?.releaseViewport();
			releasePcmViewport(clipId);
			return null;
		}
		const projectAtStart = getProject();
		if (!projectAtStart) return null;
		options.signal?.throwIfAborted();
		const clip = findClip(projectAtStart, clipId);
		const source = clip ? findSource(projectAtStart, clip.sourceId) : null;
		if (!clip || !source || source.kind === 'video' || source.kind === 'image' || isUnboundInterchangeAudioSource(source)) return null;
		// A zoomed-out waveform would synthesize the entire score just to paint it.
		// Editable MIDI uses its note carrier; explicit audio processing/export still reads PCM.
		if (isMidiClip(clip)) return null;
		const cacheKey = String(clip.id);
		const requestedRange = resolveWaveformPcmWindowRequest(options, clip.durationFrames);
		if (!requestedRange) return null;
		const { startFrame, endFrame } = requestedRange;
		const sourceFrameCount = requireWaveformSourceFrameCount(source.frameCount);
		let visibleRange;
		let peakRange;
		if (clip.warpMap == null) {
			visibleRange = clipSourceWindowRange(clip, startFrame, endFrame, sourceFrameCount);
			peakRange = clipSourceWindowRange(clip, startFrame, endFrame, sourceFrameCount, 0);
		} else {
			if (!isAudioWarpRuntimeProject(projectAtStart) || !isAudioWarpRuntimeClip(clip)) {
				throw new TypeError('A warped waveform window requires valid project and audio clip timing.');
			}
			visibleRange = audioWarpSourceWindowRange(projectAtStart, clip, { startFrame, endFrame, sourceFrameCount });
			peakRange = audioWarpSourceWindowRange(
				projectAtStart, clip, { startFrame, endFrame, sourceFrameCount, paddingFrames: 0 },
			);
		}
		const sourcePaddingFrames = resolveWaveformPcmSourcePadding(
			options.sourcePaddingFrames,
			MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES,
		);
		const viewport = !options.signal && sourcePaddingFrames === 0;
		const windowForCaller = (window: SourceLifecycleWaveformPcmWindow) => sourcePaddingFrames > 0
			? waveformPcmWindowForVisibleRange(window, visibleRange)
			: window;
		let range = {
			startFrame: Math.max(0, visibleRange.startFrame - sourcePaddingFrames),
			endFrame: Math.min(sourceFrameCount, visibleRange.endFrame + sourcePaddingFrames),
		};
		if (range.endFrame <= range.startFrame) return null;
		if (sourcePaddingFrames === 0 && range.endFrame - range.startFrame > MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES
			&& peakRange.endFrame - peakRange.startFrame <= MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES) range = peakRange;
		if (range.endFrame - range.startFrame > MAXIMUM_WAVEFORM_PCM_WINDOW_FRAMES) {
			if (sourcePaddingFrames > 0) return null;
			const pixelWidth = resolveWaveformPeakPixelWidth(options.pixelWidth);
			if (!pixelWidth || !readWaveformPeakWindow) return null;
			let maximumBlockSize;
			if (clip.warpMap != null) {
				const minimumSpan = audioWarpMinimumSourceSpanPerColumn(
					projectAtStart as Project & AudioWarpRuntimeProject,
					clip as SourceLifecycleClip & AudioWarpRuntimeClip,
					{ startFrame, endFrame, columnCount: Math.max(1, Math.ceil(pixelWidth)) },
				);
				maximumBlockSize = Math.floor(minimumSpan);
			} else {
				const durationFrames = Math.max(1, Number(clip.durationFrames) || 1);
				const sourceDurationFrames = Math.max(1, Number(clip.sourceDurationFrames) || durationFrames);
				maximumBlockSize = Math.floor(
					(endFrame - startFrame) * sourceDurationFrames / durationFrames / pixelWidth,
				);
			}
			if (maximumBlockSize < 1) return null;
			const peak = requestCachedWaveformPeakWindow({
				cacheKey, sourceId: source.id, sourceFrameCount, range: peakRange, pixelWidth, maximumBlockSize,
				maximumEntries: MAXIMUM_WAVEFORM_PCM_WINDOW_ENTRIES,
				observerSignal: options.signal,
				requests: clipWaveformPeakRequests, windows: clipWaveformPeakWindows,
				getProvider: signal => loadWaveformProvider(projectAtStart, source, signal),
				readWindow: readWaveformPeakWindow,
				isCurrent: () => getProject() === projectAtStart
					&& findClip(projectAtStart, clipId)?.sourceId === source.id
					&& Boolean(findSource(projectAtStart, source.id)),
				isRetiredError: isRetiredSourceReadError,
				publish: publishDocumentSnapshot,
			});
			if (viewport) releasePcmViewport(cacheKey);
			return peak;
		}
		const peakViewport = viewport ? clipWaveformPeakRequests.get(cacheKey) : undefined;
		let pending = clipWaveformPcmRequests.get(cacheKey);
		const pendingCoversRange = pending?.sourceId === source.id && waveformPcmWindowContains(pending, range);
		// A viewport can be satisfied synchronously while a disjoint viewport is still loading.
		const obsoleteViewport = pending?.viewport && viewport && !pendingCoversRange;
		if (pending?.signal?.aborted) {
			clipWaveformPcmRequests.delete(cacheKey);
			pending.abort();
			pending = undefined;
		}
		const cached = clipWaveformPcmWindows.get(cacheKey);
		if (cached && cached.sourceId === source.id && waveformPcmWindowContains(cached, range)) {
			peakViewport?.releaseViewport();
			if (obsoleteViewport) releasePcmViewport(cacheKey);
			clipWaveformPcmWindows.touch(cacheKey);
			return windowForCaller(cached);
		}
		if (pending && pendingCoversRange && (!pending.signal || pending.signal === options.signal)) {
			peakViewport?.releaseViewport();
			return raceAbortableRead(() => pending.promise, options.signal).then((window) => window
				? windowForCaller(window)
				: null);
		}

		const buffer = sourceBuffers.get(source.id);
		if (buffer) {
			const bufferChannels = audioBufferChannels(buffer);
			if (bufferChannels.length) {
				peakViewport?.releaseViewport();
				if (obsoleteViewport) releasePcmViewport(cacheKey);
				const channels = bufferChannels.map((channel) => (
					channel.slice(range.startFrame, range.endFrame)
				));
				const window: SourceLifecycleWaveformPcmWindow = Object.freeze({
					clipId: cacheKey,
					sourceId: source.id,
					startFrame: range.startFrame,
					endFrame: range.endFrame,
					channels: Object.freeze(channels),
				});
				if (clipWaveformPcmWindows.retain(cacheKey, window)) publishDocumentSnapshot();
				return windowForCaller(window);
			}
		}

		const controller = new AbortController();
		const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
		const request: SourceLifecycleWaveformPcmRequest = {
			sourceId: source.id,
			viewport,
			signal: options.signal,
			abort: () => controller.abort(),
			startFrame: range.startFrame,
			endFrame: range.endFrame,
			promise: raceAbortableRead(async () => {
				let provider = sourceChunkProviders.get(source.id);
				if (!provider) {
					// Join before retiring the old range. The loader defers the backend call.
					provider = await loadWaveformProvider(projectAtStart, source, signal) ?? undefined;
					if (!provider || clipWaveformPcmRequests.get(cacheKey) !== request) return null;
				}
				signal.throwIfAborted();
				return await readWaveformPcmWindow(provider, range, { signal });
			}, signal, 'immediate').then((channels) => {
				signal.throwIfAborted();
				if (clipWaveformPcmRequests.get(cacheKey) !== request) return null;
				clipWaveformPcmRequests.delete(cacheKey);
				const currentProject = getProject();
				if (!channels || !currentProject || currentProject !== projectAtStart || !findSource(currentProject, source.id)) return null;
				const window: SourceLifecycleWaveformPcmWindow = Object.freeze({
					clipId: cacheKey,
					sourceId: source.id,
					startFrame: range.startFrame,
					endFrame: range.endFrame,
					channels: Object.freeze(channels),
				});
				if (clipWaveformPcmWindows.retain(cacheKey, window)) publishDocumentSnapshot();
				return window;
			}).catch((error: unknown) => {
				if (clipWaveformPcmRequests.get(cacheKey) === request) clipWaveformPcmRequests.delete(cacheKey);
				// A window is a speculative cache fill. Losing its provider to routine
				// retirement is not a fault the user can act on, and reporting it put a
				// generic error over an export that was still running fine.
				options.signal?.throwIfAborted();
				if (controller.signal.aborted || isRetiredSourceReadError(error) || getProject() !== projectAtStart) return null;
				throw error;
			}),
		};
		clipWaveformPcmRequests.set(cacheKey, request);
		pending?.abort();
		peakViewport?.releaseViewport();
		return sourcePaddingFrames > 0
			? request.promise.then(window => window && windowForCaller(window))
			: request.promise;
	}

	return requestWaveformPcmWindow;
}
