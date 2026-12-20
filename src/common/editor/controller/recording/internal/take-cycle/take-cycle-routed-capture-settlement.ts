/* SPDX-License-Identifier: AGPL-3.0-only */

import type { TakeCycleRoutedLiveLane, TakeCycleRoutedLiveSource } from './take-cycle-routed-capture-state.ts';
import type { TakeCycleRoutedCaptureRuntime } from './take-cycle-routed-capture-types.ts';

export function stopTakeCycleCaptureSource(source: TakeCycleRoutedLiveSource, reportError: (error: unknown) => void): Promise<void> {
	source.stopping = true;
	return source.stopPromise ??= Promise.resolve().then(() => source.controller?.stop())
		.then(() => undefined, reportError).finally(() => { source.accepting = false; });
}

export async function stopTakeCycleCaptureSources(sources: readonly TakeCycleRoutedLiveSource[], reportError: (error: unknown) => void): Promise<void> {
	await Promise.all(sources.map(source => stopTakeCycleCaptureSource(source, reportError)));
}

export async function disposeTakeCycleCaptureSources(sources: readonly TakeCycleRoutedLiveSource[], reportError: (error: unknown) => void): Promise<void> {
	await Promise.all(sources.map(source => source.disposePromise ??= Promise.resolve()
		.then(() => source.controller?.dispose?.({ stopTracks: false })).then(() => undefined, reportError)));
}

export async function failTakeCycleCaptureLane(lane: TakeCycleRoutedLiveLane, error: unknown, reportError: (error: unknown) => void): Promise<void> {
	if (!lane || lane.status !== 'capturing') return;
	lane.status = 'failed';
	lane.error = error;
	if (!lane.capture) return;
	try {
		await lane.capture.discard();
	} catch (cleanupError) {
		lane.error = new AggregateError([error, cleanupError], 'Take cycle lane failure could not settle exactly.');
		reportError(lane.error);
	}
}

export function publishTakeCycleInputStopped(setStatus: TakeCycleRoutedCaptureRuntime['setStatus']): void {
	const text = 'A Take Cycle input stopped. The other inputs are still recording.';
	setStatus?.(text, 'info', { key: 'recordingTakeCycleInputStopped', fallback: text });
}

export function pauseTakeCycleCaptureTransport(
	pause: () => void,
	reportError: (error: unknown) => void,
): void {
	try {
		pause();
	} catch (error) {
		reportError(error);
	}
}

export function reportTakeCycleCaptureError(
	error: unknown,
	handleError: (error: unknown) => void,
): void {
	try {
		handleError(error);
	} catch {
		// Error reporting must never interrupt durable lane settlement.
	}
}

/** Reconcile the outer recording controller after asynchronous routed loss. */
export function settleTakeCycleRecordingSessionAfterInterruption(
	settlement: PromiseLike<unknown>,
	stopRecording: (() => PromiseLike<unknown> | unknown) | undefined,
	reportError: (error: unknown) => void,
): void {
	void Promise.resolve(settlement).catch(reportError).finally(() => {
		queueMicrotask(() => {
			try {
				void Promise.resolve(stopRecording?.()).catch(reportError);
			} catch (error) {
				reportError(error);
			}
		});
	});
}
