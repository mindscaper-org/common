/* SPDX-License-Identifier: AGPL-3.0-only */

import { interchangeError, timeUnitsToFrame } from './video-caption-interchange-contract-v27.ts';

export interface ImscExactTime { readonly numerator: bigint; readonly denominator: bigint }

/** TTML descendant offsets add to their parent's exact origin before quantization. */
export function imscTimeToFrame(time: ImscExactTime, sampleRate: number, base?: ImscExactTime): {
	readonly frame: number; readonly exact: boolean;
} {
	if (base === undefined) return timeUnitsToFrame(time.numerator, time.denominator, sampleRate);
	if (base.denominator === time.denominator) {
		return timeUnitsToFrame(time.numerator + base.numerator, time.denominator, sampleRate);
	}
	return timeUnitsToFrame(time.numerator * base.denominator + base.numerator * time.denominator,
		time.denominator * base.denominator, sampleRate);
}

export function parseImscTime(value: string, tickRate: number): ImscExactTime {
	const ticks = value.match(/^(\d+)t$/u);
	if (ticks) {
		if (tickRate === 0) throw interchangeError('IMSC tick timing requires ttp:tickRate.', 'UNSUPPORTED_PROFILE');
		return { numerator: BigInt(ticks[1] ?? 0), denominator: BigInt(tickRate) };
	}
	const clock = value.match(/^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?$/u);
	if (!clock) throw interchangeError(`Unsupported IMSC time expression: ${value}.`, 'INVALID_TIMING');
	const fraction = clock[4] ?? '';
	const denominator = 10n ** BigInt(fraction.length);
	const seconds = (BigInt(clock[1] ?? 0) * 60n + BigInt(clock[2] ?? 0)) * 60n + BigInt(clock[3] ?? 0);
	return { numerator: seconds * denominator + BigInt(fraction || 0), denominator };
}
