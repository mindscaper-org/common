/* SPDX-License-Identifier: AGPL-3.0-only */
import { interchangeAutomationPoints, type InterchangeAutomationPoint } from './interchange-automation.ts';
import { AutomationLaneCapacityError } from './automation-lane-thinning-v21.ts';
import { AUDIO_EDITOR_PROJECT_VALIDATION_HARD_LIMITS } from './project-validation-budget.ts';
import { createEnvelopeValueEvaluator } from './automation.js';
import { evaluateClipFadeAt } from './audio-clip-transition-gain.ts';
import { clamp as clampNumber } from '../foundation/number-clamp.ts';
import { compareNumbersAscending } from '../foundation/number-order.ts';

// Every persisted point costs a record and two numbers in the project traversal budget.
const MAXIMUM_ENVELOPE_POINTS = Math.floor((AUDIO_EDITOR_PROJECT_VALIDATION_HARD_LIMITS.maximumTraversalNodes - 1) / 3);

interface EnvelopeConversion {
	readonly onClamped?: () => void;
	readonly onCapacity?: () => void;
}

type ClipEnvelope = readonly Readonly<{ frame: number; value: number }>[];

/** Legacy clip envelopes are linear; encode held discontinuities at adjacent samples. */
export function interchangeClipEnvelope(points: readonly InterchangeAutomationPoint[], duration: number,
	convert: (value: number) => number = value => value, limits: EnvelopeConversion = {}): ClipEnvelope {
	let projected: readonly InterchangeAutomationPoint[];
	try {
		projected = interchangeAutomationPoints(points, value => {
			const authored = convert(value), bounded = clampNumber(authored, 0, 16);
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

/** A shortened clip's ordinary fade-out handle would move its authored ramp. */
export function interchangeCroppedFadeEnvelope(envelope: ClipEnvelope, duration: number, authoredDuration: number,
	fadeOut: number, fadeInScale: number): ClipEnvelope | null {
	return projectGainEnvelope(envelope, 0, duration, authoredDuration, 0, fadeOut, fadeInScale);
}

/** Preserve clip-local automation and the phase of a fade crossing the start of a retained tail. */
export function interchangeTailEnvelope(envelope: ClipEnvelope, start: number, duration: number,
	authoredDuration: number, fadeIn = 0, fadeOut = 0): ClipEnvelope | null {
	return projectGainEnvelope(envelope, start, duration, authoredDuration, fadeIn, fadeOut, 1);
}

function projectGainEnvelope(envelope: ClipEnvelope, start: number, duration: number, authoredDuration: number,
	fadeIn: number, fadeOut: number, scale: number): ClipEnvelope | null {
	const envelopeValueAt = createEnvelopeValueEvaluator(envelope, start + duration);
	const envelopeAt = (frame: number) => envelopeValueAt(frame + start);
	const fadeInAt = (frame: number) => evaluateClipFadeAt(frame + start, authoredDuration, fadeIn, 'in');
	const fadeOutAt = (frame: number) => evaluateClipFadeAt(frame + start, authoredDuration, fadeOut, 'out');
	const factors = [envelopeAt, fadeInAt, fadeOutAt];
	const valueAt = (frame: number) => scale * envelopeAt(frame) * fadeInAt(frame) * fadeOutAt(frame);
	const anchors = new Set([0, duration]);
	for (const frame of [...envelope.map(point => point.frame), fadeIn, authoredDuration - fadeOut]) {
		if (start < frame && frame < start + duration) anchors.add(frame - start);
	}
	const boundaries = [...anchors].sort(compareNumbersAscending);
	const curves = boundaries.slice(1).map((right, index) => {
		const left = boundaries[index]!;
		return { left, right, nonlinear: factors.filter(factor => factor(left) !== factor(right)).length > 1 };
	});
	const exact = boundaries.length + curves.reduce((extra, { left, right, nonlinear }) => extra + (nonlinear ? right - left - 1 : 0), 0)
		<= MAXIMUM_ENVELOPE_POINTS;
	const points = [{ frame: 0, value: valueAt(0) }];
	for (const { left, right, nonlinear } of curves) {
		if (nonlinear) {
			if (exact) for (let frame = left + 1; frame < right; frame++) points.push({ frame, value: valueAt(frame) });
			else if (!appendApproximation(left, right, valueAt(left), valueAt(right))) return null;
		}
		if (points.length >= MAXIMUM_ENVELOPE_POINTS) return null;
		points.push({ frame: right, value: valueAt(right) });
	}
	return points;

	function appendApproximation(left: number, right: number, a: number, b: number): boolean {
		const middle = left + Math.floor((right - left) / 2);
		if (middle <= left) return true;
		const value = valueAt(middle);
		const probe = left + Math.ceil((right - left) * 2 / 3);
		const deviation = (frame: number, gain: number) => Math.abs(gain - (a + (b - a) * (frame - left) / (right - left)));
		// Two interior values detect a curved product even when it crosses the linear approximation at its midpoint.
		if (deviation(middle, value) <= 1e-5 && deviation(probe, valueAt(probe)) <= 1e-5) return true;
		if (!appendApproximation(left, middle, a, value) || points.length >= MAXIMUM_ENVELOPE_POINTS) return false;
		points.push({ frame: middle, value });
		return appendApproximation(middle, right, value, b);
	}
}

function envelopeValue(points: readonly InterchangeAutomationPoint[], frame: number): number {
	const index = points.findIndex(point => point.frame >= frame);
	if (index < 0) return points.at(-1)!.value;
	const next = points[index]!, previous = points[index - 1];
	if (!previous || next.frame === frame) return next.value;
	if (previous.interpolation === 'hold') return previous.value;
	return previous.value + (next.value - previous.value) * (frame - previous.frame) / (next.frame - previous.frame);
}
