/* SPDX-License-Identifier: AGPL-3.0-only */

import { clamp } from '../foundation/number-clamp.ts';

export type ClipFadeShape = number | 'audacity-logarithmic' | 'audacity-exponential' | 'square-root';

export function isClipFadeShape(value: unknown): value is ClipFadeShape {
	return value === 'audacity-logarithmic' || value === 'audacity-exponential' || value === 'square-root'
		|| (typeof value === 'number' && value >= 0.15 && value <= 6);
}

export function requireClipFadeShape(value: unknown, field: string): ClipFadeShape {
	if (!isClipFadeShape(value)) throw new RangeError(`${field} has an unsupported fade shape.`);
	return value;
}

/** Audacity 4.1 normalizes its 40 dB exponential to an exact zero at the quiet end. */
export function clipFadeShapeGain(progress: number, shape: ClipFadeShape | undefined): number {
	if (progress <= 0) return 0;
	if (progress >= 1) return 1;
	switch (shape) {
		case 'audacity-exponential': return (100 ** (progress - 1) - 0.01) / 0.99;
		case 'audacity-logarithmic': return 1 + Math.log10(0.01 + 0.99 * progress) / 2;
		case 'square-root': return Math.sqrt(progress);
		case undefined: return progress;
		default: return Math.sin(progress * Math.PI / 2) ** shape;
	}
}

/** Continuous curve handles edit the power of a sine, starting at today's midpoint gain. */
export function editableClipFadeExponent(shape: ClipFadeShape | undefined): number {
	if (typeof shape === 'number') return shape;
	return clamp(Math.log(clipFadeShapeGain(0.5, shape)) / Math.log(Math.SQRT1_2), 0.15, 6);
}
