/* SPDX-License-Identifier: AGPL-3.0-only */

import { clamp } from '../../../../foundation/number-clamp.ts';

export interface CapturePauseSpan {
	readonly startedAtMs: number;
	readonly endedAtMs: number;
	readonly durationMs: number;
}

export interface CaptureActiveTimeSnapshot {
	readonly startedAtMs: number;
	readonly observedAtMs: number;
	readonly stoppedAtMs: number | null;
	readonly wallTimeMs: number;
	readonly pausedTimeMs: number;
	readonly activeTimeMs: number;
	readonly activeTimeUs: number;
	readonly paused: boolean;
	readonly pauseSpans: readonly Readonly<CapturePauseSpan>[];
}

export interface FramescaperCaptureActiveTimeClock {
	/** Read a delayed native arrival without advancing the monotonic lifecycle clock. */
	readonly activeTimeUsAt: (receivedAtMs: number) => number;
	readonly snapshot: (observedAtMs: number) => Readonly<CaptureActiveTimeSnapshot>;
	readonly pause: (pausedAtMs: number) => Readonly<CaptureActiveTimeSnapshot>;
	readonly resume: (resumedAtMs: number) => Readonly<CaptureActiveTimeSnapshot>;
	readonly stop: (stoppedAtMs: number) => Readonly<CaptureActiveTimeSnapshot>;
}

/**
 * Creates one caller-clocked media timeline. Pauses stay explicit and are
 * removed from packet presentation time without changing the monotonic origin.
 */
export function createFramescaperCaptureActiveTimeClock(
	startedAtMs: number, initiallyPaused = false,
): FramescaperCaptureActiveTimeClock {
	const normalizedStart = finiteNonNegativeTime(startedAtMs, 'Capture clock start time');
	let lastObservedAtMs = normalizedStart;
	let currentPauseStartedAtMs: number | null = initiallyPaused ? normalizedStart : null;
	let stoppedAtMs: number | null = null;
	let pauseSpans: readonly Readonly<CapturePauseSpan>[] = Object.freeze([]);
	let completedPausedTimeMs = 0;

	function observe(value: number, action: string): number {
		const observedAtMs = finiteNonNegativeTime(value, `Capture clock ${action} time`);
		if (observedAtMs < lastObservedAtMs) {
			throw new RangeError('Capture clock time cannot move backwards.');
		}
		lastObservedAtMs = observedAtMs;
		return observedAtMs;
	}

	function assertRunning(): void {
		if (stoppedAtMs !== null) throw new Error('Capture clock is already stopped.');
	}

	function createSnapshot(requestedAtMs: number): Readonly<CaptureActiveTimeSnapshot> {
		const effectiveObservedAtMs = stoppedAtMs ?? requestedAtMs;
		const openPausedTimeMs = currentPauseStartedAtMs === null
			? 0
			: effectiveObservedAtMs - currentPauseStartedAtMs;
		const wallTimeMs = effectiveObservedAtMs - normalizedStart;
		const pausedTimeMs = completedPausedTimeMs + openPausedTimeMs;
		const activeTimeMs = wallTimeMs - pausedTimeMs;
		const activeTimeUs = millisecondsToSafeMicroseconds(activeTimeMs);
		return Object.freeze({
			startedAtMs: normalizedStart,
			observedAtMs: effectiveObservedAtMs,
			stoppedAtMs,
			wallTimeMs,
			pausedTimeMs,
			activeTimeMs,
			activeTimeUs,
			paused: currentPauseStartedAtMs !== null,
			pauseSpans,
		});
	}

	function activeTimeUsAt(receivedAtMs: number): number {
		const received = finiteNonNegativeTime(receivedAtMs, 'Capture receipt time');
		const at = clamp(stoppedAtMs ?? received, normalizedStart, received);
		const completedMs = at >= (pauseSpans.at(-1)?.endedAtMs ?? normalizedStart)
			? completedPausedTimeMs
			: pauseSpans.reduce((total, span) => total + Math.max(0, Math.min(at, span.endedAtMs) - span.startedAtMs), 0);
		const pausedMs = completedMs + (currentPauseStartedAtMs === null ? 0 : Math.max(0, at - currentPauseStartedAtMs));
		return millisecondsToSafeMicroseconds(at - normalizedStart - pausedMs);
	}

	function snapshot(observedAtMs: number): Readonly<CaptureActiveTimeSnapshot> {
		return createSnapshot(observe(observedAtMs, 'observation'));
	}

	function pause(pausedAtMs: number): Readonly<CaptureActiveTimeSnapshot> {
		assertRunning();
		if (currentPauseStartedAtMs !== null) throw new Error('Capture clock is already paused.');
		const normalizedPause = observe(pausedAtMs, 'pause');
		currentPauseStartedAtMs = normalizedPause;
		return createSnapshot(normalizedPause);
	}

	function resume(resumedAtMs: number): Readonly<CaptureActiveTimeSnapshot> {
		assertRunning();
		if (currentPauseStartedAtMs === null) throw new Error('Capture clock is not paused.');
		const normalizedResume = observe(resumedAtMs, 'resume');
		closePause(currentPauseStartedAtMs, normalizedResume);
		return createSnapshot(normalizedResume);
	}

	function stop(value: number): Readonly<CaptureActiveTimeSnapshot> {
		assertRunning();
		const normalizedStop = observe(value, 'stop');
		if (currentPauseStartedAtMs !== null) {
			closePause(currentPauseStartedAtMs, normalizedStop);
		}
		stoppedAtMs = normalizedStop;
		return createSnapshot(normalizedStop);
	}

	function closePause(startedAtMs: number, endedAtMs: number): void {
		const durationMs = endedAtMs - startedAtMs;
		pauseSpans = Object.freeze([...pauseSpans, Object.freeze({ startedAtMs, endedAtMs, durationMs })]);
		completedPausedTimeMs += durationMs;
		currentPauseStartedAtMs = null;
	}

	return Object.freeze({ snapshot, activeTimeUsAt, pause, resume, stop });
}

function finiteNonNegativeTime(value: number, name: string): number {
	if (!Number.isFinite(value) || value < 0) {
		throw new RangeError(`${name} must be a finite non-negative number.`);
	}
	return value;
}

function millisecondsToSafeMicroseconds(milliseconds: number): number {
	const microseconds = Math.round(milliseconds * 1_000);
	if (!Number.isSafeInteger(microseconds) || microseconds < 0) {
		throw new RangeError('Capture active time exceeds the safe microsecond range.');
	}
	return microseconds;
}
