/* SPDX-License-Identifier: AGPL-3.0-only */

import type { TimelineWaveformClip } from './waveform-view-model.ts';
import { clamp as clampNumber } from '../../../foundation/number-clamp.ts';

/** Keep FFT context around the painted clip range without changing its pixel timing. */
export function spectrogramPcmContextClip(
	clip: TimelineWaveformClip,
	fftWindowSize: number,
): TimelineWaveformClip {
	const halfWindow = Math.floor(clampNumber(fftWindowSize, 0, 8_192) / 2);
	return {
		...clip,
		waveformStartFrame: Math.max(0, clip.waveformStartFrame - halfWindow),
		waveformEndFrame: Math.min(clip.durationFrames, clip.waveformEndFrame + halfWindow),
	};
}
