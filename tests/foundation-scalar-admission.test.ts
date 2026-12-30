/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	booleanOr, finiteNumberOr, isFiniteNumber, isNonBlankString, isNonEmptyString, stringOr, trimmedStringOr,
} from '../src/common/foundation/scalar-admission.ts';
import { requireBoolean, requireNonEmptyString } from '../src/common/foundation/required-value.ts';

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

function describeNumber(value: number | string) {
	if (isFiniteNumber(value)) return value.toPrecision(3);
	return typeof value === 'string' ? value : value.toFixed(1);
}

function textLength(value: string | undefined) {
	if (isNonEmptyString(value)) return value.length;
	return value === undefined ? -1 : value.length;
}

test('finite fallbacks retain signed zero and leave invalid values uncoerced', () => {
	assert.equal(finiteNumberOr(-0, 7), -0);
	assert.equal(finiteNumberOr(2, 7), 2);
	const fallback = { reason: 'invalid' };
	for (const value of [Infinity, NaN, '4', null, 2n, { valueOf() { throw new Error('coercion'); } }]) {
		assert.equal(finiteNumberOr(value, fallback), fallback);
	}
});

test('string fallbacks retain empty and untrimmed text', () => {
	assert.equal(stringOr('', 'fallback'), '');
	assert.equal(stringOr('  value ', 'fallback'), '  value ');
	for (const value of [undefined, 1, [], { toString() { throw new Error('coercion'); } }]) {
		assert.equal(stringOr(value, null), null);
	}
});


test('Boolean fallbacks preserve explicit false and only accept Boolean primitives', () => {
	const fallback = Object.freeze({ reason: 'invalid' });
	assert.equal(booleanOr(false, fallback), false);
	assert.equal(booleanOr(true, fallback), true);
	for (const value of [0, 'true', [], undefined, null, Object(false)]) {
		assert.equal(booleanOr(value, fallback), fallback);
	}
});

test('trimmed fallbacks preserve blank strings and never coerce other values', () => {
	const withSideEffects = { toString() { throw new Error('Value must be checked without coercion.'); } };
	assert.equal(trimmedStringOr(' \u00a0text\t ', null), 'text');
	assert.equal(trimmedStringOr('\n \t', 'fallback'), '');
	assert.equal(trimmedStringOr(withSideEffects, null), null);
});

test('nonblank admission accepts text with surrounding whitespace and rejects whitespace alone', () => {
	const inputs = ['', '\u00a0\t', ' word ', '\u0000', undefined, null, ['word'], Object('word')];
	assert.deepEqual(inputs.filter(isNonBlankString), [' word ', '\u0000']);
	const whitespace = '\u00a0';
	assert.ok(isNonEmptyString(whitespace));
	if (isNonBlankString(whitespace)) assert.fail('Whitespace alone is blank.');
	assert.equal(whitespace.length, 1);
});

test('required scalars retain false and whitespace with the original error labels', () => {
	assert.equal(requireBoolean(false, 'Enabled'), false);
	assert.equal(requireNonEmptyString('  ', 'Name'), '  ');
	assert.throws(() => requireBoolean('false', 'Enabled'), {
		name: 'TypeError', message: 'Enabled must be a boolean.',
	});
	assert.throws(() => requireNonEmptyString('', 'Name'), {
		name: 'TypeError', message: 'Name must be a non-empty string.',
	});
});
