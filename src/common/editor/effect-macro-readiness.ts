/* SPDX-License-Identifier: AGPL-3.0-only */

import { isObjectValue } from '../foundation/object-value.ts';

export function isZeroMacroNoiseReductionStep(
	effect: Readonly<{ type?: unknown; params?: unknown }>,
): boolean {
	return effect.type === 'audacity-noise-reduction'
		&& isRecord(effect.params) && effect.params.reductionDb === 0;
}

/** A nonzero reduction needs a profile that travels with the draft. */
export function effectMacroMissingEmbeddedNoiseProfile(
	effects: readonly Readonly<{
		readonly type?: unknown;
		readonly enabled?: unknown;
		readonly params?: unknown;
		readonly context?: Readonly<Record<string, unknown>>;
	}>[],
): boolean {
	return effects.some((effect) => effect.enabled !== false
		&& effect.type === 'audacity-noise-reduction'
		&& !isZeroMacroNoiseReductionStep(effect)
		&& !isRecord(effect.context?.noiseProfile));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return isObjectValue(value) && !Array.isArray(value);
}
