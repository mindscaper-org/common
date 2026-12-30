/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { compareNumbersAscending, compareNumbersDescending } from '../src/common/foundation/number-order.ts';

test('numeric comparators order integers and infinities in both directions', () => {
	const values = [10, 2, -2, Infinity, -Infinity, 2];
	assert.deepEqual([...values].sort(compareNumbersAscending), [-Infinity, -2, 2, 2, 10, Infinity]);
	assert.deepEqual([...values].sort(compareNumbersDescending), [Infinity, 10, 2, 2, -2, -Infinity]);
});

test('numeric comparators preserve subtraction results for signed zero and NaN', () => {
	assert.equal(compareNumbersAscending(-0, 0), -0);
	assert.equal(compareNumbersDescending(0, -0), -0);
	assert.equal(compareNumbersAscending(NaN, 0), NaN);
	assert.equal(compareNumbersDescending(Infinity, Infinity), NaN);
});
