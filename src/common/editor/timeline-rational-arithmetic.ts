/* SPDX-License-Identifier: AGPL-3.0-only */

import { requireSafeInteger } from '../foundation/safe-integer-range.ts';

export interface Rational { readonly num: number; readonly den: number }
export type RationalInput = Rational | number;

export interface BigFraction {
	readonly numerator: bigint;
	readonly denominator: bigint;
}

const MAX_RATIONAL_DENOMINATOR = 1_000_000;
const MAXIMUM_SAFE_RATIONAL_COMPONENT = BigInt(Number.MAX_SAFE_INTEGER);

export function normalizeRational(
	value: RationalInput,
	options: Readonly<{ maximumDenominator?: number }> = {},
): Rational {
	const maximumDenominator = positiveSafeInteger(options.maximumDenominator ?? MAX_RATIONAL_DENOMINATOR, 'maximumDenominator');
	let num: number;
	let den: number;
	if (typeof value === 'number') {
		if (Number.isSafeInteger(value)) {
			num = value || 0;
			den = 1;
		} else {
			const exact = numberFraction(value);
			assertSafeRational(exact);
			num = Number(exact.numerator);
			den = Number(exact.denominator);
		}
	} else {
		if (!value || typeof value !== 'object') throw new TypeError('A rational value is required.');
		const numerator = safeInteger(value.num, 'rational.num');
		const denominator = nonZeroSafeInteger(value.den, 'rational.den');
		const divisor = gcdNumber(numerator, denominator);
		num = (numerator / divisor) * Math.sign(denominator) || 0;
		den = Math.abs(denominator) / divisor;
	}
	if (den > maximumDenominator) throw new RangeError(`Rational denominator exceeds ${maximumDenominator}.`);
	return Object.freeze({ num, den });
}

export function bigFraction(value: RationalInput): BigFraction {
	if (typeof value === 'number') return numberFraction(value);
	if (!value || typeof value !== 'object') throw new TypeError('A rational value is required.');
	return normalizeBigFraction(
		BigInt(safeInteger(value.num, 'rational.num')),
		BigInt(nonZeroSafeInteger(value.den, 'rational.den')),
	);
}

/** Reuse an equal adjacent rational during one traversal, including mutable input rows. */
export function createExactRationalReader(): (value: RationalInput) => BigFraction {
	let previousNum: number;
	let previousDen: number;
	let previous: BigFraction | undefined;
	return (value) => {
		if (!value || typeof value !== 'object') return bigFraction(value);
		const num = safeInteger(value.num, 'rational.num');
		const den = nonZeroSafeInteger(value.den, 'rational.den');
		if (previous && num === previousNum && den === previousDen) return previous;
		previousNum = num;
		previousDen = den;
		previous = normalizeBigFraction(BigInt(num), BigInt(den));
		return previous;
	};
}

function numberFraction(value: number): BigFraction {
	const number = finiteNumber(value, 'rational');
	if (Number.isSafeInteger(number)) return { numerator: BigInt(number), denominator: 1n };
	const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(number.toString());
	if (!match) throw new RangeError('The number cannot be represented as a finite rational.');
	const sign = match[1] === '-' ? -1n : 1n;
	const decimals = match[3] ?? '';
	const exponent = Number(match[4] ?? 0) - decimals.length;
	let numerator = BigInt(`${match[2]}${decimals}`) * sign;
	let denominator = 1n;
	if (exponent >= 0) numerator *= 10n ** BigInt(exponent);
	else denominator = 10n ** BigInt(-exponent);
	return normalizeBigFraction(numerator, denominator);
}

export function normalizeBigFraction(numerator: bigint, denominator: bigint): BigFraction {
	if (denominator === 0n) throw new RangeError('A rational denominator cannot be zero.');
	if (denominator < 0n) {
		numerator = -numerator;
		denominator = -denominator;
	}
	const divisor = gcdBigInt(absoluteBigInt(numerator), denominator);
	return Object.freeze({ numerator: numerator / divisor, denominator: denominator / divisor });
}

export function assertSafeRational(value: BigFraction): void {
	if (absoluteBigInt(value.numerator) > MAXIMUM_SAFE_RATIONAL_COMPONENT || value.denominator > MAXIMUM_SAFE_RATIONAL_COMPONENT) {
		throw new RangeError('The rational result is outside the safe integer domain.');
	}
}

export function publicRational(value: BigFraction): Rational {
	assertSafeRational(value);
	return Object.freeze({ num: Number(value.numerator), den: Number(value.denominator) });
}

export function safeBigFraction(value: RationalInput): BigFraction {
	const exact = bigFraction(value);
	assertSafeRational(exact);
	return exact;
}

export function integerFraction(value: number | bigint): BigFraction {
	return { numerator: BigInt(value), denominator: 1n };
}

export function addFractions(left: BigFraction, right: BigFraction, scale = 1n): BigFraction {
	const divisor = gcdBigInt(left.denominator, right.denominator);
	const leftFactor = right.denominator / divisor;
	const rightFactor = left.denominator / divisor;
	return normalizeBigFraction(
		left.numerator * leftFactor + right.numerator * rightFactor * scale,
		rightFactor * right.denominator,
	);
}

export function subtractFractions(left: BigFraction, right: BigFraction): BigFraction {
	return addFractions(left, right, -1n);
}

export function multiplyFractions(left: BigFraction, right: BigFraction): BigFraction {
	const leftDivisor = gcdBigInt(absoluteBigInt(left.numerator), absoluteBigInt(right.denominator));
	const rightDivisor = gcdBigInt(absoluteBigInt(right.numerator), absoluteBigInt(left.denominator));
	return normalizeBigFraction(
		(left.numerator / leftDivisor) * (right.numerator / rightDivisor),
		(left.denominator / rightDivisor) * (right.denominator / leftDivisor),
	);
}

export function divideFractions(left: BigFraction, right: BigFraction): BigFraction {
	if (right.numerator === 0n) throw new RangeError('Cannot divide by zero.');
	return multiplyFractions(left, { numerator: right.denominator, denominator: right.numerator });
}

export function compareFractions(left: BigFraction, right: BigFraction): -1 | 0 | 1 {
	const difference = left.numerator * right.denominator - right.numerator * left.denominator;
	return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

/** Project an exact held-tempo span to samples with one final reduction. */
export function tempoSegmentSamples(end: BigFraction, start: BigFraction, bpm: BigFraction, samplesPerMinute: bigint): BigFraction {
	if (bpm.numerator === 0n) throw new RangeError('Cannot divide by zero.');
	const span = subtractFractions(end, start);
	return normalizeBigFraction(
		span.numerator * samplesPerMinute * bpm.denominator,
		span.denominator * bpm.numerator,
	);
}

export function gcdNumber(left: number, right: number): number {
	left = Math.abs(left);
	right = Math.abs(right);
	while (right) [left, right] = [right, left % right];
	return left || 1;
}

export function gcdBigInt(left: bigint, right: bigint): bigint {
	while (right) [left, right] = [right, left % right];
	return left || 1n;
}

export function absoluteBigInt(value: bigint): bigint { return value < 0n ? -value : value; }

export function finiteNumber(value: number, name: string): number {
	if (!Number.isFinite(value)) throw new RangeError(`${name} must be finite.`);
	return value;
}

export function safeInteger(value: number, name: string): number {
	return requireSafeInteger(value, name);
}

export function positiveSafeInteger(value: number, name: string): number {
	const result = safeInteger(value, name);
	if (result <= 0) throw new RangeError(`${name} must be positive.`);
	return result;
}

export function nonZeroSafeInteger(value: number, name: string): number {
	const result = safeInteger(value, name);
	if (!result) throw new RangeError(`${name} cannot be zero.`);
	return result;
}
