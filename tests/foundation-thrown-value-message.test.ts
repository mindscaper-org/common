/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { thrownValueMessage } from '../src/common/foundation/thrown-value-message.ts';

test('thrown errors retain their messages including empty and untrimmed text', () => {
	assert.equal(thrownValueMessage(new Error()), '');
	assert.equal(thrownValueMessage(new TypeError('  detail  ')), '  detail  ');
	assert.equal(thrownValueMessage(new AggregateError([new Error('inner')], 'outer')), 'outer');
});

test('other thrown values use ordinary string conversion once', () => {
	let conversions = 0;
	const value = {
		message: 'unrelated',
		[Symbol.toPrimitive](hint: string): string {
			assert.equal(hint, 'string');
			conversions += 1;
			return 'converted';
		},
	};
	assert.equal(thrownValueMessage(value), 'converted');
	assert.equal(conversions, 1);
	assert.equal(thrownValueMessage(Symbol('failure')), 'Symbol(failure)');
	assert.equal(thrownValueMessage(undefined), 'undefined');
	const failure = new Error('conversion failed');
	assert.throws(
		() => thrownValueMessage({ toString(): never { throw failure; } }),
		error => error === failure,
	);
});
