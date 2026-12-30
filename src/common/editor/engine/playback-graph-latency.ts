/* SPDX-License-Identifier: AGPL-3.0-only */

import type { EngineRuntimeHost, EngineRuntimeMethodMap } from './runtime-types.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';

export const enginePlaybackGraphLatencyMethods = {
	getPlaybackGraphLatencyFrames(this: EngineRuntimeHost): number {
		const frames = this.graph?.latencyFrames;
		return typeof frames === 'number' && isSafeIntegerInRange(frames, 1) ? frames : 0;
	},
	getPlaybackAudibleStartTime(this: EngineRuntimeHost): number | null {
		return this.state === 'playing' && this.context && Number.isFinite(this.playbackStartTime)
			? this.playbackStartTime : null;
	},
} satisfies EngineRuntimeMethodMap<'getPlaybackGraphLatencyFrames' | 'getPlaybackAudibleStartTime'>;
