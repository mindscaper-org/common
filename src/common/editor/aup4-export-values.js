/* SPDX-License-Identifier: AGPL-3.0-only */

import { scaleSampleFrame, secondsToSampleFrame } from './timeline-time.ts';
import { clamp as clampNumber } from '../foundation/number-clamp.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';

// Scalar guards, frame arithmetic and the error shape the AUP4 exporter
// validates every snapshot value through. Split out of aup4-export.js to keep
// that module under its maintainability ratchet; no behaviour changes here.

export function scaleBoundary(frame, inputRate, outputRate) {
	if (Number.isSafeInteger(inputRate) && Number.isSafeInteger(outputRate)) {
		return scaleSampleFrame(frame, inputRate, outputRate, 'point');
	}
	return Math.max(0, secondsToSampleFrame(frame / inputRate, outputRate, 'point'));
}

export function scaledRangeLength(startFrame, endFrame, inputRate, outputRate) {
	return Math.max(0, scaleBoundary(endFrame, inputRate, outputRate) - scaleBoundary(startFrame, inputRate, outputRate));
}

export function positiveRate(value, name) {
	const number = Number(value);
	if (!Number.isFinite(number) || number <= 0 || number > 768_000) throw exportError(`${name} is invalid.`, 'INVALID_SAMPLE_RATE');
	return Math.round(number);
}

export function positiveChannelCount(value) {
	const number = Number(value);
	if (!isSafeIntegerInRange(number, 1, 64)) throw exportError('Audacity-project source channelCount is invalid.', 'INVALID_SOURCE_AUDIO');
	return number;
}

export function finiteNonNegative(value, fallback) {
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function boundedFrame(value, maximum) {
	const number = Number(value);
	return Number.isSafeInteger(number) ? clampNumber(number, 0, maximum) : 0;
}

export function nonNegativeFrame(value, name) {
	const number = Number(value);
	if (!isSafeIntegerInRange(number, 0)) throw exportError(`${name} is invalid.`, 'INVALID_SNAPSHOT');
	return number;
}

export function positiveFrame(value, name) {
	const number = Number(value);
	if (!isSafeIntegerInRange(number, 1)) throw exportError(`${name} is invalid.`, 'INVALID_SNAPSHOT');
	return number;
}

export function clone(value) {
	if (typeof structuredClone === 'function') return structuredClone(value);
	return JSON.parse(JSON.stringify(value));
}

export function exportError(message, code) {
	const error = new Error(message);
	error.name = 'Aup4ExportError';
	error.code = code;
	return error;
}
