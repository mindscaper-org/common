/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { isFiniteNumber, isNonEmptyString } from '../src/common/foundation/scalar-admission.ts';

test('finite number admission preserves signed zero and avoids coercion', () => {
	const numbers = [-0, 0, Number.MIN_VALUE, -Number.MAX_VALUE];
	const candidates: unknown[] = [
		...numbers, NaN, Infinity, -Infinity, undefined, null, false, '2', 2n,
		{ valueOf() { throw new Error('Value must be checked without coercion.'); } },
	];
	assert.deepEqual(candidates.filter(isFiniteNumber), numbers);
});

test('non-empty string admission retains whitespace and accepts only strings', () => {
	const text = ['name', ' ', '\u0000', '𝄞'];
	const candidates: unknown[] = [
		...text, '', null, undefined, 0, ['word'],
		{ toString() { throw new Error('Value must be checked without coercion.'); } },
	];
	assert.deepEqual(candidates.filter(isNonEmptyString), text);
});

test('the rejected branches can still represent nonfinite numbers and empty strings', () => {
	assert.equal(describeNumber(Infinity), 'Infinity');
	assert.equal(describeNumber('unknown'), 'unknown');
	assert.equal(textLength(''), 0);
	assert.equal(textLength(undefined), -1);
});

function describeNumber(value: number | string): string {
	if (isFiniteNumber(value)) return value.toPrecision(3);
	return typeof value === 'string' ? value : value.toFixed(1);
}

function textLength(value: string | undefined): number {
	if (isNonEmptyString(value)) return value.length;
	return value === undefined ? -1 : value.length;
}
