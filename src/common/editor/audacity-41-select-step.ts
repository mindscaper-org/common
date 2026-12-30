/* SPDX-License-Identifier: AGPL-3.0-only */

import { createMacroCommandStep } from './macro-command-steps.ts';
import { isNonArrayObject } from '../foundation/non-array-object.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';
import { clampUpperFirst } from '../foundation/number-clamp.ts';

export const AUDACITY_41_SELECT_HANDLER = 'trackedit/select';

/** Audacity's UI stores signed offsets and one-based track numbers. */
export function audacity41SelectCommand(data: unknown, projectTrackCount: number) {
	if (!isNonArrayObject(data)) throw new TypeError('Audacity Select needs a settings object.');
	const { time, tracks, start, end, relativeTo, firstTrack, trackCount, mode } = data as Readonly<Record<string, unknown>>;
	const timeParams = time === 'WholeProject' ? { start: 0, end: 0, relativeTo: 'Project' }
		: time === 'Range' ? relativeRange(start, end, relativeTo) : null;
	if (!timeParams) throw new RangeError('Audacity Select has an invalid time mode.');
	const trackParams = tracks === 'All' ? { track: 0, trackCount: projectTrackCount, mode: 'Set' }
		: tracks === 'Range' ? trackRange(firstTrack, trackCount, mode, projectTrackCount) : null;
	if (!trackParams) throw new RangeError('Audacity Select has an invalid track mode.');
	const { start: from, end: to, relativeTo: anchor } = timeParams;
	const { track, trackCount: count, mode: trackMode } = trackParams;
	// Audacity 4.1 admits larger counts and offsets than the legacy text parser.
	const command = createMacroCommandStep('Select', { id: 'audacity-41-select', params: { relativeTo: anchor, mode: trackMode } });
	return { ...command, params: { ...command.params, start: from, end: to, track, trackCount: count } };
}

function relativeRange(start: unknown, end: unknown, relativeTo: unknown) {
	if (typeof relativeTo !== 'string' || typeof start !== 'number' || typeof end !== 'number'
		|| !Number.isFinite(start) || !Number.isFinite(end)) throw new RangeError('Audacity Select has invalid time offsets.');
	const direction = relativeTo === 'ProjectEnd' || relativeTo === 'SelectionEnd' ? -1 : 1;
	return { start: direction * start, end: direction * end, relativeTo };
}

function trackRange(first: unknown, count: unknown, mode: unknown, projectTrackCount: number) {
	const start = positiveTrackNumber(first ?? 1);
	return { track: clampUpperFirst(projectTrackCount - 1, 0, start - 1), trackCount: positiveTrackNumber(count ?? 1), mode };
}

function positiveTrackNumber(value: unknown): number {
	if (typeof value !== 'number' || !isSafeIntegerInRange(value, 1, 0x7fff_ffff)) {
		throw new RangeError('Audacity Select needs positive track numbers and counts.');
	}
	return value;
}
