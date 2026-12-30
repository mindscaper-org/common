/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeIntegerInRange, requireNonNegativeSafeInteger, requirePositiveSafeInteger, requireSafeInteger } from '../src/common/foundation/safe-integer-range.ts';

test('safe integer bounds are inclusive and retain signed zero', () => {
	assert.equal(isSafeIntegerInRange(-1, 0), false);
	assert.equal(isSafeIntegerInRange(-0, 0), true);
	assert.equal(isSafeIntegerInRange(0, 1), false);
	assert.equal(isSafeIntegerInRange(1, 1), true);
	assert.equal(isSafeIntegerInRange(-0, undefined, 0), true);
	assert.equal(isSafeIntegerInRange(1, undefined, 0), false);
	assert.equal(isSafeIntegerInRange(-3, -3, 5), true);
	assert.equal(isSafeIntegerInRange(5, -3, 5), true);
	assert.equal(isSafeIntegerInRange(-4, -3, 5), false);
	assert.equal(isSafeIntegerInRange(6, -3, 5), false);
	assert.equal(isSafeIntegerInRange(0, 1, -1), false);
});

test('safe integer bounds reject unsafe, fractional, and coercible values', () => {
	const { MIN_SAFE_INTEGER, MAX_SAFE_INTEGER } = Number;
	assert.equal(isSafeIntegerInRange(MIN_SAFE_INTEGER, MIN_SAFE_INTEGER, MAX_SAFE_INTEGER), true);
	assert.equal(isSafeIntegerInRange(MAX_SAFE_INTEGER, MIN_SAFE_INTEGER, MAX_SAFE_INTEGER), true);
	const object = { [Symbol.toPrimitive]() { throw new Error('Value was coerced.'); } };
	for (const value of [MIN_SAFE_INTEGER - 1, MAX_SAFE_INTEGER + 1, 0.5, NaN, Infinity, -Infinity, '1', 1n, null, true, Symbol(), object]) {
		assert.equal(isSafeIntegerInRange(value, MIN_SAFE_INTEGER), false);
		assert.equal(isSafeIntegerInRange(value, undefined, MAX_SAFE_INTEGER), false);
		assert.equal(isSafeIntegerInRange(value, MIN_SAFE_INTEGER, MAX_SAFE_INTEGER), false);
	}
});

test('required safe integers preserve their bounds, messages and signed-zero rules', () => {
	assert.equal(requireSafeInteger(Number.MIN_SAFE_INTEGER, 'Frame'), Number.MIN_SAFE_INTEGER);
	assert.throws(() => requireSafeInteger('4', 'Frame'), { name: 'RangeError', message: 'Frame must be a safe integer.' });
	assert.equal(requirePositiveSafeInteger(1, 'Length'), 1);
	assert.throws(() => requirePositiveSafeInteger(0, 'Length'), { name: 'RangeError', message: 'Length must be a positive safe integer.' });
	assert.equal(requireNonNegativeSafeInteger(-0, 'Offset'), -0);
	assert.equal(requireNonNegativeSafeInteger(0, 'Offset', true), 0);
	assert.throws(() => requireNonNegativeSafeInteger(-0, 'Offset', true), { name: 'RangeError', message: 'Offset must be a non-negative safe integer.' });
});
