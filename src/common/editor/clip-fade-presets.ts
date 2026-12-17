/* SPDX-License-Identifier: AGPL-3.0-only */

import { editableClipFadeExponent, type ClipFadeShape } from './clip-fade-shape.ts';

/** Logarithmic and exponential approximate fast and slow fades in the powered-sine family. */
export const END_FADE_SHAPE_PRESETS = [
	{ id: 'linear', shape: undefined },
	{ id: 'logarithmic', shape: 0.5 },
	{ id: 'exponential', shape: 3 },
	{ id: 's-curve', shape: 2 },
	{ id: 'constant-power', shape: 1 },
	{ id: 'square-root', shape: 'square-root' },
] as const;

/** Paired sine/cosine exponents preserve squared power at 1 and summed volume at 2. */
export const CROSSFADE_SHAPE_PRESETS = [
	{ id: 'constant-power', shape: 1 },
	{ id: 'constant-volume', shape: 2 },
] as const;

export type EndFadeShapePresetId = typeof END_FADE_SHAPE_PRESETS[number]['id'];
export type CrossfadeShapePresetId = typeof CROSSFADE_SHAPE_PRESETS[number]['id'];

const PRESET_SHAPE_EPSILON = 1e-9;

/** The design system's small curve glyphs accept only linear and powered sine curves. */
export function fadeShapeForGlyph(shape: ClipFadeShape | undefined): number | 'linear' {
	return shape === undefined ? 'linear' : editableClipFadeExponent(shape);
}

function matchesShape(shape: ClipFadeShape | undefined, preset: ClipFadeShape | undefined): boolean {
	if (typeof shape !== 'number' || typeof preset !== 'number') return shape === preset;
	return Math.abs(shape - preset) <= PRESET_SHAPE_EPSILON;
}

/** Linear remains an absent shape so old linear ramps retain their exact gain. */
export function selectedEndFadeShapePreset(shape: ClipFadeShape | undefined): EndFadeShapePresetId | null {
	if (shape === 'audacity-logarithmic') return 'logarithmic';
	if (shape === 'audacity-exponential') return 'exponential';
	return END_FADE_SHAPE_PRESETS.find(preset => matchesShape(shape, preset.shape))?.id ?? null;
}

export function selectedCrossfadeShapePreset(
	outShape: ClipFadeShape | undefined,
	inShape: ClipFadeShape | undefined,
): CrossfadeShapePresetId | null {
	return CROSSFADE_SHAPE_PRESETS.find(preset => (
		matchesShape(outShape ?? 1, preset.shape) && matchesShape(inShape ?? 1, preset.shape)
	))?.id ?? null;
}
