/* SPDX-License-Identifier: AGPL-3.0-only */

import { raceAbortablePromise, raceAbortableRead } from '../../../../foundation/abort-race.ts';
import type {
	SourceLifecycleWaveformPeakRequest,
	SourceLifecycleWaveformPeakWindow,
} from './source-lifecycle-types.d.ts';
import type {
	WaveformPcmRange,
	WaveformPeakWindowOptions,
	WaveformPeakWindow,
} from '../waveform-analysis.ts';
import { MAXIMUM_WAVEFORM_PEAK_WINDOW_BUCKETS } from '../../../waveform-peak-contract.ts';
import { planWaveformPeakWindow } from './waveform-peak-window-plan.ts';

type Awaitable<Value> = PromiseLike<Value> | Value;

interface WaveformPeakWindowCacheOptions<Provider> {
	readonly cacheKey: string;
	readonly sourceId: string;
	readonly sourceFrameCount?: number;
	readonly range: WaveformPcmRange;
	readonly pixelWidth: number;
	readonly maximumBlockSize: number;
	readonly maximumEntries: number;
	readonly observerSignal?: AbortSignal;
	readonly requests: Map<string, SourceLifecycleWaveformPeakRequest>;
	readonly windows: Map<string, SourceLifecycleWaveformPeakWindow>;
	readonly getProvider: (signal: AbortSignal) => Promise<Provider | null>;
	readonly readWindow: (
		provider: Provider,
		range: WaveformPcmRange,
		options: WaveformPeakWindowOptions,
	) => Awaitable<WaveformPeakWindow>;
	readonly isCurrent: () => boolean;
	readonly isRetiredError: (error: unknown) => boolean;
	readonly publish: () => void;
}

/** Own the bounded, viewport-local peak cache used when an exact PCM request is too large. */
export async function requestCachedWaveformPeakWindow<Provider>({
	cacheKey,
	sourceId,
	sourceFrameCount,
	range,
	pixelWidth,
	maximumBlockSize,
	maximumEntries,
	observerSignal,
	requests,
	windows,
	getProvider,
	readWindow,
	isCurrent,
	isRetiredError,
	publish,
}: WaveformPeakWindowCacheOptions<Provider>): Promise<SourceLifecycleWaveformPeakWindow | null> {
	observerSignal?.throwIfAborted();
	const plan = planWaveformPeakWindow(range, pixelWidth, maximumBlockSize, sourceFrameCount);
	const blockSize = plan.blockSize;
	if (blockSize < 1) throw new RangeError('This waveform scale requires individual PCM samples.');
	const pending = requests.get(cacheKey);
	const pendingMatches = Boolean(pending && pending.sourceId === sourceId
		&& peakRequestContains(pending, range, blockSize));
	const cached = windows.get(cacheKey);
	if (cached && cached.sourceId === sourceId && peakRequestContains(cached, range, blockSize)) {
		if (pending && !pendingMatches) {
			requests.delete(cacheKey);
			pending.abort();
		}
		windows.delete(cacheKey);
		windows.set(cacheKey, cached);
		return cached;
	}
	if (pending && pendingMatches) return pending.observe(observerSignal);
	requests.delete(cacheKey);
	if (Math.ceil((plan.endFrame - plan.startFrame) / blockSize)
		> MAXIMUM_WAVEFORM_PEAK_WINDOW_BUCKETS) {
		pending?.abort();
		return null;
	}
	const displaced = pending ? [pending] : [];
	while (requests.size >= maximumEntries) {
		const oldestKey = requests.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = requests.get(oldestKey);
		requests.delete(oldestKey);
		if (oldest) displaced.push(oldest);
	}
	const controller = new AbortController();
	let startProvider!: (provider: Promise<Provider | null>) => void;
	const providerReady = new Promise<Provider | null>(resolve => { startProvider = resolve; });
	let neededByViewport = false;
	let observers = 0;
	function releaseIfIdle() {
		if (!neededByViewport && observers === 0 && requests.get(cacheKey) === request) {
			requests.delete(cacheKey);
			controller.abort();
		}
	}
	const request: SourceLifecycleWaveformPeakRequest = {
		sourceId,
		startFrame: plan.startFrame, endFrame: plan.endFrame,
		blockSize,
		abort: () => controller.abort(),
		releaseViewport() {
			neededByViewport = false;
			releaseIfIdle();
		},
		observe(signal) {
			if (!signal) {
				neededByViewport = true;
				return request.promise;
			}
			observers += 1;
			let observing = true;
			const detach = () => {
				if (!observing) return;
				observing = false;
				observers -= 1;
				releaseIfIdle();
			};
			return raceAbortablePromise(request.promise, signal, (aborted) => {
				detach();
				return aborted.reason;
			}).finally(detach);
		},
		promise: providerReady.then((provider) => {
			if (!provider || controller.signal.aborted || requests.get(cacheKey) !== request || !isCurrent()) return null;
			return raceAbortableRead(() => readWindow(provider, { startFrame: plan.startFrame, endFrame: plan.endFrame }, {
				pixelWidth: plan.pixelWidth, maximumBlockSize: plan.maximumBlockSize, signal: controller.signal,
			}), controller.signal, 'immediate');
		}).then((result) => {
			if (!result || requests.get(cacheKey) !== request) {
				if (requests.get(cacheKey) === request) requests.delete(cacheKey);
				return null;
			}
			requests.delete(cacheKey);
			if (!isCurrent()) return null;
			const window: SourceLifecycleWaveformPeakWindow = Object.freeze({
				clipId: cacheKey,
				sourceId,
				startFrame: result.startFrame,
				endFrame: result.endFrame,
				blockSize: result.blockSize,
				pixelsPerSample: result.pixelsPerSample,
				channels: Object.freeze(result.channels),
			});
			windows.delete(cacheKey);
			windows.set(cacheKey, window);
			while (windows.size > maximumEntries) {
				const oldestKey = windows.keys().next().value;
				if (oldestKey === undefined) break;
				windows.delete(oldestKey);
			}
			publish();
			return window;
		}).catch((error: unknown) => {
			if (requests.get(cacheKey) === request) requests.delete(cacheKey);
			if (controller.signal.aborted || isRetiredError(error) || !isCurrent()) return null;
			throw error;
		}),
	};
	requests.set(cacheKey, request);
	const observed = request.observe(observerSignal);
	// Join source acquisition before the caller retires the previous viewport representation.
	startProvider(raceAbortableRead(() => getProvider(controller.signal), controller.signal, 'immediate'));
	for (const previous of displaced) previous.abort();
	return observed;
}

function peakRequestContains(
	window: WaveformPcmRange & Readonly<{ blockSize: number }>,
	range: WaveformPcmRange,
	maximumBlockSize: number,
): boolean {
	return window.startFrame <= range.startFrame
		&& window.endFrame >= range.endFrame
		&& window.blockSize <= maximumBlockSize;
}
