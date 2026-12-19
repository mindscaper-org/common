/* SPDX-License-Identifier: AGPL-3.0-only */
import { interchangeAutomationPoints, type InterchangeAutomationPoint } from './interchange-automation.ts';
import { AutomationLaneCapacityError } from './automation-lane-thinning-v21.ts';
import { AUDIO_EDITOR_PROJECT_VALIDATION_HARD_LIMITS } from './project-validation-budget.ts';

// Every persisted point costs a record and two numbers in the project traversal budget.
const MAXIMUM_ENVELOPE_POINTS = Math.floor((AUDIO_EDITOR_PROJECT_VALIDATION_HARD_LIMITS.maximumTraversalNodes - 1) / 3);

interface EnvelopeConversion {
	readonly onClamped?: () => void;
	readonly onCapacity?: () => void;
}

/** Legacy clip envelopes are linear; encode held discontinuities at adjacent samples. */
export function interchangeClipEnvelope(points: readonly InterchangeAutomationPoint[], duration: number,
	convert: (value: number) => number = value => value, limits: EnvelopeConversion = {}): readonly Readonly<{ frame: number; value: number }>[] {
	let projected: readonly InterchangeAutomationPoint[];
	try {
		projected = interchangeAutomationPoints(points, value => {
			const authored = convert(value), bounded = Math.max(0, Math.min(16, authored));
			if (authored !== bounded) limits.onClamped?.();
			return bounded;
		});
	} catch (error) {
		if (!(error instanceof AutomationLaneCapacityError) || !limits.onCapacity) throw error;
		limits.onCapacity();
		return [];
	}
	if (!projected.length) return [];
	const output = new Map<number, number>();
	for (const frame of [0, duration]) output.set(frame, envelopeValue(projected, frame));
	for (const [index, point] of projected.entries()) {
		if (point.frame > duration) break;
		output.set(point.frame, point.value);
		const next = projected[index + 1];
		if (point.interpolation === 'hold' && next && next.frame <= duration) output.set(next.frame - 1, point.value);
		if (output.size <= MAXIMUM_ENVELOPE_POINTS) continue;
		if (!limits.onCapacity) throw new RangeError('Imported clip envelope exceeds the project point budget.');
		limits.onCapacity();
		return [];
	}
	return [...output].sort(([a], [b]) => a - b).map(([frame, value]) => ({ frame, value }));
}

function envelopeValue(points: readonly InterchangeAutomationPoint[], frame: number): number {
	const index = points.findIndex(point => point.frame >= frame);
	if (index < 0) return points.at(-1)!.value;
	const next = points[index]!, previous = points[index - 1];
	if (!previous || next.frame === frame) return next.value;
	if (previous.interpolation === 'hold') return previous.value;
	return previous.value + (next.value - previous.value) * (frame - previous.frame) / (next.frame - previous.frame);
}
