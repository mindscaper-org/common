/* SPDX-License-Identifier: AGPL-3.0-only */

import { interchangeError, timeUnitsToFrame } from './video-caption-interchange-contract-v27.ts';

export interface ImscExactTime { readonly numerator: bigint; readonly denominator: bigint }

const SECONDS_PER_UNIT: ReadonlyMap<string, bigint> = new Map([['h', 3600n], ['m', 60n]]);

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
	const offset = value.match(/^(\d+)(?:\.(\d{1,9}))?(ms|h|m|s|t)$/u);
	if (offset) {
		const [, whole = '0', fraction = '', unit = 's'] = offset;
		const decimalScale = 10n ** BigInt(fraction.length);
		const numerator = BigInt(whole) * decimalScale + BigInt(fraction || '0');
		if (unit === 't') {
			if (tickRate === 0) throw interchangeError('IMSC tick timing requires ttp:tickRate.', 'UNSUPPORTED_PROFILE');
			return { numerator, denominator: decimalScale * BigInt(tickRate) };
		}
		if (unit === 'ms') return { numerator, denominator: decimalScale * 1000n };
		return { numerator: numerator * (SECONDS_PER_UNIT.get(unit) ?? 1n), denominator: decimalScale };
	}
	const clock = value.match(/^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?$/u);
	if (!clock) throw interchangeError(`Unsupported IMSC time expression: ${value}.`, 'INVALID_TIMING');
	const fraction = clock[4] ?? '';
	const denominator = 10n ** BigInt(fraction.length);
	const seconds = (BigInt(clock[1] ?? 0) * 60n + BigInt(clock[2] ?? 0)) * 60n + BigInt(clock[3] ?? 0);
	return { numerator: seconds * denominator + BigInt(fraction || 0), denominator };
}
