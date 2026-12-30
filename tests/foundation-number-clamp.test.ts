/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { clamp, clampUpperFirst } from '../src/common/foundation/number-clamp.ts';

test('clamp keeps in-range values and uses the nearest bound outside the range', () => {
	assert.equal(clamp(-3, -2, 4), -2);
	assert.equal(clamp(1, -2, 4), 1);
	assert.equal(clamp(8, -2, 4), 4);
});

test('clamp preserves numeric behavior for signed zero, NaN, and reversed bounds', () => {
	assert.equal(clamp(-0, -1, 1), -0);
	assert.equal(clamp(-0, 0, 1), 0);
	assert.equal(clamp(NaN, 0, 1), NaN);
	assert.equal(clamp(5, 4, 2), 4);
});

test('upper-first clamping keeps the upper bound when bounds are reversed', () => {
	assert.equal(clampUpperFirst(1, -2, 4), 1);
	assert.equal(clampUpperFirst(-3, -2, 4), -2);
	assert.equal(clampUpperFirst(8, -2, 4), 4);
	assert.equal(clampUpperFirst(5, 4, 2), 2);
	assert.equal(clampUpperFirst(0, 0, -0), -0);
	assert.equal(clampUpperFirst(NaN, 0, 1), NaN);
});
