/* SPDX-License-Identifier: AGPL-3.0-only */

import { clamp, parameterToLinearGain } from './dawproject-format.ts';
import { interchangeAutomationPoints } from './interchange-automation.ts';
import type { DawprojectAutomationPoint } from './dawproject-import-timeline.ts';

interface GainPoint { readonly frame: number; readonly value: number }

/** Linear DAWproject points interpolate in their declared parameter unit. */
export function dawprojectImportedVolumeCurve(
	points: readonly DawprojectAutomationPoint[], unit: string | null, maximum: number,
): GainPoint[] {
	const admitted = points.filter(point => parameterToLinearGain(point.value, unit) !== null);
	return dawprojectVolumeEnvelope(interchangeAutomationPoints(admitted,
		value => clamp(parameterToLinearGain(value, unit) ?? 1, 0, maximum), { allowNegativeInfinity: unit === 'decibel' }));
}

/** Hold until the sample before a jump in the legacy linear envelope. */
function dawprojectVolumeEnvelope(points: readonly DawprojectAutomationPoint[]): GainPoint[] {
	return points.flatMap(({ frame, value, interpolation }, index) => {
		const next = points[index + 1];
		return interpolation === 'hold' && next && next.frame > frame + 1 && next.value !== value
			? [{ frame, value }, { frame: next.frame - 1, value }] : [{ frame, value }];
	});
}
