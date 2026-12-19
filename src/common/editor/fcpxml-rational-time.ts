/* SPDX-License-Identifier: AGPL-3.0-only */

import { normalizeRational, type Rational } from './timeline-time.ts';

export function parseFcpxmlTime(value: string): Rational {
	const match = value.match(/^(-?\d+)(?:\/(\d+))?s$/u);
	if (!match) throw new TypeError('FCPXML time must be rational seconds.');
	return normalizeRational({ num: Number(match[1]), den: Number(match[2] ?? 1) });
}

/** FCPXML can retain a native media boundary without crossing a frame grid. */
export function fcpxmlRationalTime(numerator: bigint, denominator: bigint): string {
	if (denominator <= 0n) throw new RangeError('An FCPXML time requires a positive denominator.');
	if (numerator === 0n) return '0s';
	let divisor = numerator < 0n ? -numerator : numerator;
	let remainder = denominator;
	while (remainder) [divisor, remainder] = [remainder, divisor % remainder];
	const reducedNumerator = numerator / divisor;
	const reducedDenominator = denominator / divisor;
	return reducedDenominator === 1n ? `${reducedNumerator}s` : `${reducedNumerator}/${reducedDenominator}s`;
}
