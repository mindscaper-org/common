/* SPDX-License-Identifier: AGPL-3.0-only */

import type { Rational } from './timeline-time.ts';

const PROGRESSIVE_RATES: ReadonlyMap<string, Rational> = new Map([
	['2398', { num: 24_000, den: 1_001 }], ['24', { num: 24, den: 1 }], ['25', { num: 25, den: 1 }],
	['2997', { num: 30_000, den: 1_001 }], ['30', { num: 30, den: 1 }], ['50', { num: 50, den: 1 }],
	['5994', { num: 60_000, den: 1_001 }], ['60', { num: 60, den: 1 }],
]);

/** Apple’s predefined interlaced names specify field cadence. */
export function fcpxmlPredefinedFormatRate(name: string | undefined): Rational | undefined {
	const match = /^FFVideoFormat(?:DV)?(?:720|1080|\d+x\d+)([pi])(\d+)(?:_16x9)?$/u.exec(name ?? '');
	if (!match) return undefined;
	const code = match[2]!;
	const frameCode = match[1] === 'p' ? code : code === '50' ? '25' : code === '5994' ? '2997' : '';
	const rate = PROGRESSIVE_RATES.get(frameCode);
	return rate ? Object.freeze({ ...rate }) : undefined;
}
