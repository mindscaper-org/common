/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { formatTimeForA11y } from '../vendor/audacity-design-system/components/src/utils/announce.ts';

test('formatTimeForA11y spells the documented shapes out in words', () => {
	for (const [input, expected] of [
		[0, '0 seconds'],
		[0.5, '0.5 seconds'],
		[1, '1 second'],
		[65, '1 minute 5 seconds'],
		[3725, '1 hour 2 minutes 5 seconds'],
	] as const) {
		assert.equal(formatTimeForA11y(input), expected);
	}
});

test('formatTimeForA11y carries a rounded-up seconds remainder into minutes and hours', () => {
	for (const [input, expected] of [
		[59.94, '59.9 seconds'],
		[59.95, '1 minute'],
		[59.97, '1 minute'],
		[119.98, '2 minutes'],
		[3599.98, '1 hour'],
		[3659.99, '1 hour 1 minute'],
		[7199.99, '2 hours'],
	] as const) {
		assert.equal(formatTimeForA11y(input), expected);
	}
});

test('formatTimeForA11y never announces a sixty-second or sixty-minute remainder', () => {
	for (let tenths = 0; tenths <= 72000; tenths += 1) {
		const spoken = formatTimeForA11y(tenths / 10 + 0.06);
		assert.doesNotMatch(spoken, /\b60 (?:seconds|minutes)\b/u, `${tenths / 10 + 0.06} → ${spoken}`);
	}
});

test('formatTimeForA11y rejects non-finite and negative inputs', () => {
	assert.equal(formatTimeForA11y(Number.NaN), '0 seconds');
	assert.equal(formatTimeForA11y(Number.POSITIVE_INFINITY), '0 seconds');
	assert.equal(formatTimeForA11y(-1), '0 seconds');
});
