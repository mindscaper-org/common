/* SPDX-License-Identifier: AGPL-3.0-only */

import { CLICK_WINDOW_SIZE } from '../../../audacity-effects/live-capabilities.js';
import type { StreamedEffectStep } from '../../../streamed-effects/admission.ts';
import type { EffectTarget } from '../effect-selection-service.ts';
import { clamp } from '../../../../foundation/number-clamp.ts';

/** Give short Source Editor edits one bounded window of real native PCM. */
export function sourceClickRemovalContext(target: EffectTarget, effect: StreamedEffectStep) {
	const { sourceFrameCount, durationFrames } = target;
	const minimumFrames = CLICK_WINDOW_SIZE / 2;
	if (effect.type !== 'audacity-click-removal' || !target.sourceId || sourceFrameCount === undefined
		|| sourceFrameCount <= minimumFrames || durationFrames > minimumFrames
		|| Number(effect.params.threshold) === 0 || Number(effect.params.maximumWidth) === 0) return null;
	const windowFrames = Math.min(sourceFrameCount, CLICK_WINDOW_SIZE);
	const centeredStart = target.startFrame - Math.floor((windowFrames - durationFrames) / 2);
	const startFrame = clamp(centeredStart, 0, sourceFrameCount - windowFrames);
	return { startFrame, endFrame: startFrame + windowFrames, durationFrames: windowFrames };
}
