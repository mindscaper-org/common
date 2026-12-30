/* SPDX-License-Identifier: AGPL-3.0-only */

interface TimelinePlaybackFrameLoopOptions {
	readonly requestFrame: (callback: FrameRequestCallback) => number;
	readonly cancelFrame: (frame: number) => void;
	readonly readPosition: () => number | TimelinePlaybackClock;
	readonly renderPosition: (positionFrame: number) => void;
}

interface TimelinePlaybackClock {
	readonly positionFrame: number;
	readonly framesPerSecond: number;
	readonly startFrame: number | null;
	readonly endFrame: number;
}

interface TimelinePositionTelemetry {
	readonly positionFrame?: unknown;
	readonly transportState?: unknown;
	readonly compactedRecording?: unknown;
}

export type TimelinePlaybackFollowMode = 'none' | 'page' | 'pinned';

interface TimelinePlaybackScrollOptions {
	readonly mode: TimelinePlaybackFollowMode;
	readonly playheadX: number;
	readonly scrollX: number;
	readonly viewportWidth: number;
	readonly leadingInset: number;
	readonly suspended?: boolean;
}

export interface TimelinePlaybackScrollResolution {
	readonly suspended: boolean;
	readonly targetScrollX: number | null;
}

const ACCESSIBLE_POSITION_UPDATES_PER_SECOND = 4;

export function lowRateTimelinePositionFrame(
	telemetry: TimelinePositionTelemetry,
	sampleRate: number,
) {
	const positionFrame = Math.max(0, Math.round(Number(telemetry.positionFrame) || 0));
	if (telemetry.transportState !== 'playing' && telemetry.transportState !== 'recording') {
		return positionFrame;
	}
	const intervalFrames = Math.max(1, Math.round(
		(Number(sampleRate) || 48_000) / ACCESSIBLE_POSITION_UPDATES_PER_SECOND,
	));
	return Math.floor(positionFrame / intervalFrames) * intervalFrames;
}

/** Capture outlives finite backing playback; compacted capture follows only written frames. */
export function liveTimelinePositionFrame(
	telemetry: TimelinePositionTelemetry,
	readEnginePosition: () => number,
) {
	if (telemetry.transportState !== 'recording') return readEnginePosition();
	const recordedFrame = Math.max(0, Math.round(Number(telemetry.positionFrame) || 0));
	return telemetry.compactedRecording ? recordedFrame : Math.max(recordedFrame, readEnginePosition());
}

export function resolveTimelinePlaybackScroll({
	mode,
	playheadX,
	scrollX,
	viewportWidth,
	leadingInset,
	suspended = false,
}: TimelinePlaybackScrollOptions): TimelinePlaybackScrollResolution {
	const position = Math.max(0, Number(playheadX) || 0);
	const viewportStart = Math.max(0, Number(scrollX) || 0);
	const viewport = Math.max(1, Number(viewportWidth) || 1);
	const inset = Math.max(0, Number(leadingInset) || 0);
	const visible = position >= viewportStart + inset && position <= viewportStart + viewport;
	if (mode === 'none') return { suspended: false, targetScrollX: null };
	if (suspended && !visible) return { suspended: true, targetScrollX: null };
	if (mode === 'pinned') {
		return { suspended: false, targetScrollX: Math.max(0, position - viewport / 2) };
	}
	return {
		suspended: false,
		targetScrollX: position < viewportStart + inset || position >= viewportStart + viewport
			? Math.max(0, position - inset)
			: null,
	};
}

export interface TimelinePlaybackFrameLoop {
	dispose(): void;
	resetPosition(): void;
	start(): void;
	stop(): void;
}

const MAX_PLAYHEAD_OFFSET_MS = 50;
const PLAYHEAD_RESYNC_MS = 100;

/** Advance the visible cursor between stepped audio-clock readings. */
function createTimelinePlaybackPosition() {
	let previous: TimelinePlaybackClock | null = null;
	let lastPaintMs = 0;
	let visibleFrame = 0;
	let hasAdvanced = false;
	return {
		reset() { previous = null; },
		project(clock: number | TimelinePlaybackClock, timestamp: number) {
			if (typeof clock === 'number') {
				previous = null;
				return clock;
			}
			const elapsedMs = timestamp - lastPaintMs;
			const framesPerMs = clock.framesPerSecond / 1000;
			const maxOffset = framesPerMs * MAX_PLAYHEAD_OFFSET_MS;
			const advanced = previous ? clock.positionFrame - previous.positionFrame : 0;
			const uninterrupted = previous !== null && clock.startFrame === previous.startFrame
				&& clock.endFrame === previous.endFrame && clock.framesPerSecond === previous.framesPerSecond
				&& elapsedMs < PLAYHEAD_RESYNC_MS && advanced >= 0
				&& advanced <= elapsedMs * framesPerMs + maxOffset;
			if (uninterrupted && hasAdvanced) {
				const predicted = visibleFrame + elapsedMs * framesPerMs;
				// Reconcile gradually so a new audio quantum cannot pull the cursor backward.
				const corrected = predicted + (clock.positionFrame - predicted) * elapsedMs / PLAYHEAD_RESYNC_MS;
				visibleFrame = Math.min(clock.endFrame, clock.positionFrame + maxOffset,
					Math.max(visibleFrame, corrected, clock.positionFrame - maxOffset));
			} else {
				visibleFrame = clock.positionFrame;
			}
			// Confirm audio has started moving before predicting from a scheduled start.
			hasAdvanced = uninterrupted && (hasAdvanced || advanced > 0);
			previous = clock;
			lastPaintMs = timestamp;
			return visibleFrame;
		},
	};
}

export function createTimelinePlaybackFrameLoop({
	requestFrame,
	cancelFrame,
	readPosition,
	renderPosition,
}: TimelinePlaybackFrameLoopOptions): TimelinePlaybackFrameLoop {
	let frame: number | null = null;
	let running = false;
	let disposed = false;
	const position = createTimelinePlaybackPosition();
	const draw: FrameRequestCallback = (timestamp) => {
		frame = null;
		if (!running || disposed) return;
		renderPosition(position.project(readPosition(), timestamp));
		frame = requestFrame(draw);
	};
	const stop = () => {
		running = false;
		position.reset();
		if (frame === null) return;
		cancelFrame(frame);
		frame = null;
	};
	return {
		dispose() {
			disposed = true;
			stop();
		},
		resetPosition: position.reset,
		start() {
			if (disposed || running) return;
			running = true;
			frame = requestFrame(draw);
		},
		stop,
	};
}
