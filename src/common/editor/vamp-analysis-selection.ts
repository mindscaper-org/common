/* SPDX-License-Identifier: AGPL-3.0-only */

import { resolveSelectionRange } from './selection-range.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

export function resolveVampAnalysisSelection(project: unknown, selectedClipId: string | null, durationFrames: number) {
	if (!isSafeIntegerInRange(durationFrames, 1)) return null;
	const range = resolveSelectionRange(project, { selectedClipId });
	return range && range.endFrame <= durationFrames ? range : null;
}
