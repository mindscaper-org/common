/* SPDX-License-Identifier: AGPL-3.0-only */

import type { EditorActionRuntime } from '../action-facade-runtime.ts';

type Runtime = Pick<EditorActionRuntime, 'engine' | 'state' | 'handleTransport' | 'endScrub' | 'normalizePlaybackFrame'>;
type WrapAction = <Args extends unknown[], Result>(operation: (...args: Args) => Result) => (...args: Args) => Result;

/** Reuse the transport's preparation and recording guards for cursor commands. */
export function createTransportCursorActions(runtime: Runtime, wrap: WrapAction) {
	const { engine, state, handleTransport, endScrub, normalizePlaybackFrame } = runtime;
	const recordingOwnsPlayhead = () => state.recordingStarting || state.recordingAdmissionPending || state.timedRecordingPreparing || state.timedRecording || state.recorder;
	const seek = (frame: number) => {
		if (recordingOwnsPlayhead()) return engine.getPositionFrames();
		endScrub();
		const next = normalizePlaybackFrame(frame);
		return engine.seek(next, { maximumFrame: next });
	};
	return {
		seek: wrap(seek),
		playStop: wrap(() => handleTransport(recordingOwnsPlayhead() || ['playing', 'paused'].includes(engine.getState().state) ? 'stop' : 'play')),
		pause: wrap(() => engine.getState().state === 'playing' ? handleTransport('play') : undefined),
		playFromStart: wrap(async () => {
			if (recordingOwnsPlayhead()) return;
			await handleTransport('stop');
			await handleTransport('jump-start');
			return await handleTransport('play');
		}),
		seekAndPlay: wrap(async (frame: number) => {
			if (recordingOwnsPlayhead()) return;
			seek(frame);
			if (engine.getState().state !== 'playing') await handleTransport('play');
		}),
	};
}
