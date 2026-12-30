/* SPDX-License-Identifier: AGPL-3.0-only */

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { CLIP_CONTENT_OFFSET } from '@soundscaper/design-system/constants';

import { subscribeEnginePlayheadDiscontinuity } from '../../engine/playhead-discontinuity.ts';
import type { EnginePublicApi } from '../../engine/public-api.ts';
import { useAudioEditorTelemetrySelector } from '../DesignSystemRuntime.jsx';
import {
	createTimelinePlaybackFrameLoop,
	liveTimelinePositionFrame,
	lowRateTimelinePositionFrame,
	resolveTimelinePlaybackScroll,
	type TimelinePlaybackFollowMode,
} from './timeline-playback-frame-loop.ts';
import { readTimelineContentScrollX } from './timeline-scroll-space.ts';
import { projectTimelinePlaybackFrame } from './timeline-playhead-projection.ts';

interface PlaybackTelemetrySnapshot {
	readonly positionFrame?: number;
	readonly transportState?: string;
	readonly compactedRecording?: boolean;
}

interface PlaybackProjectionController {
	readonly engine?: Partial<Pick<EnginePublicApi, 'getPositionFrames' | 'getState'>>;
	readonly getTelemetrySnapshot: () => PlaybackTelemetrySnapshot;
	readonly subscribeTelemetry: (listener: () => void) => () => void;
}

export function TimelinePlaybackProjection({
	controller,
	rootRef,
	scrollRef,
	pixelsPerSecond,
	sampleRate,
	viewportWidth,
	followMode,
}: Readonly<{
	controller: PlaybackProjectionController;
	rootRef: RefObject<HTMLElement | null>;
	scrollRef: RefObject<HTMLElement | null>;
	pixelsPerSecond: number;
	sampleRate: number;
	viewportWidth: number;
	followMode: TimelinePlaybackFollowMode;
}>) {
	const positionFrame = useAudioEditorTelemetrySelector(
		controller,
		(telemetry: PlaybackTelemetrySnapshot) => lowRateTimelinePositionFrame(telemetry, sampleRate),
	);
	const transportState = useAudioEditorTelemetrySelector(
		controller,
		(telemetry: PlaybackTelemetrySnapshot) => telemetry.transportState || 'stopped',
	);
	const latestPositionRef = useRef(positionFrame);
	const displayedPositionRef = useRef(positionFrame);
	const suspendedRef = useRef(false);
	const automaticScrollRef = useRef<number | null>(null);
	latestPositionRef.current = positionFrame;
	const projectPosition = useCallback((rawFrame: number, follow: boolean) => {
		const frame = Math.max(0, Number(rawFrame) || 0);
		displayedPositionRef.current = frame;
		const playheadX = CLIP_CONTENT_OFFSET
			+ frame / Math.max(1, sampleRate) * pixelsPerSecond;
		const scroll = scrollRef.current;
		const projection = projectTimelinePlaybackFrame(rootRef.current, scroll, {
			mode: followMode, follow, playheadX, viewportWidth,
			leadingInset: CLIP_CONTENT_OFFSET, suspended: suspendedRef.current,
		});
		suspendedRef.current = projection.suspended;
		if (!scroll || projection.targetDomScrollX === null) return;
		automaticScrollRef.current = projection.targetDomScrollX;
		scroll.scrollLeft = projection.targetDomScrollX;
	}, [followMode, pixelsPerSecond, rootRef, sampleRate, scrollRef, viewportWidth]);

	useEffect(() => {
		suspendedRef.current = false;
	}, [followMode]);

	useEffect(() => {
		const scroll = scrollRef.current;
		if (!scroll) return undefined;
		let previousScrollLeft = scroll.scrollLeft;
		const handleScroll = () => {
			const currentScrollLeft = scroll.scrollLeft;
			if (Math.abs(previousScrollLeft - currentScrollLeft) <= 1) return;
			previousScrollLeft = currentScrollLeft;
			const automaticScroll = automaticScrollRef.current;
			if (automaticScroll !== null && Math.abs(automaticScroll - currentScrollLeft) <= 1) {
				automaticScrollRef.current = null;
				return;
			}
			automaticScrollRef.current = null;
			const playheadX = CLIP_CONTENT_OFFSET
				+ displayedPositionRef.current / Math.max(1, sampleRate) * pixelsPerSecond;
			suspendedRef.current = resolveTimelinePlaybackScroll({
				mode: followMode,
				playheadX,
				scrollX: readTimelineContentScrollX(scroll),
				viewportWidth,
				leadingInset: CLIP_CONTENT_OFFSET,
				suspended: true,
			}).suspended;
		};
		scroll.addEventListener('scroll', handleScroll);
		return () => scroll.removeEventListener('scroll', handleScroll);
	}, [followMode, pixelsPerSecond, sampleRate, scrollRef, viewportWidth]);

	useLayoutEffect(() => {
		if (transportState === 'playing' || transportState === 'recording') return;
		projectPosition(positionFrame, false);
		// A paused commit can mount another output playhead without changing time.
	});

	useEffect(() => {
		if (transportState !== 'playing' && transportState !== 'recording') return undefined;
		const engine = controller.engine;
		const readEnginePosition = () => engine?.getPositionFrames?.() ?? latestPositionRef.current;
		const loop = createTimelinePlaybackFrameLoop({
			requestFrame: (callback) => globalThis.requestAnimationFrame(callback),
			cancelFrame: (frame) => globalThis.cancelAnimationFrame(frame),
			readPosition: () => {
				const telemetry = controller.getTelemetrySnapshot();
				if (telemetry.transportState !== 'playing') return liveTimelinePositionFrame(telemetry, readEnginePosition);
				const clock = engine?.getState?.();
				if (clock?.state !== 'playing' || clock.cutPreview) return clock?.positionFrame ?? readEnginePosition();
				return {
					positionFrame: clock.positionFrame,
					framesPerSecond: sampleRate * clock.playbackRate,
					startFrame: clock.playbackStartFrame ?? null,
					endFrame: clock.loop.enabled ? clock.loop.endFrame - 1 : clock.playbackEndFrame ?? clock.durationFrames,
				};
			},
			renderPosition: (frame) => projectPosition(frame, true),
		});
		const unsubscribe = engine ? subscribeEnginePlayheadDiscontinuity(engine, loop.resetPosition) : undefined;
		loop.start();
		return () => { unsubscribe?.(); loop.dispose(); };
	}, [controller, projectPosition, sampleRate, transportState]);

	return null;
}
