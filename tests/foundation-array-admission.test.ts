/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { arrayOrEmpty, isNonEmptyArray } from '../src/common/foundation/array-admission.ts';

test('array admission preserves the original array and creates fresh fallbacks', () => {
	const values = Object.freeze([1, 2]);
	assert.equal(arrayOrEmpty(values), values);

	const first = arrayOrEmpty(new Uint8Array([0]));
	const second = arrayOrEmpty({ 0: 1, length: 1 });
	assert.equal(first.length, 0);
	assert.deepEqual(second, []);
	assert.notEqual(first, second);
	first.push(4);
	assert.deepEqual(second, []);
});

test('array admission preserves failure when inspecting a revoked proxy', () => {
	const proxy = Proxy.revocable([], {});
	proxy.revoke();
	assert.throws(() => arrayOrEmpty(proxy.proxy), TypeError);
});


test('nonempty array admission observes length once after checking the value is an array', () => {
	let reads = 0;
	const array = new Proxy(Array<unknown>(1), {
		get(target, property, receiver) {
			assert.equal(property, 'length');
			reads += 1;
			return Reflect.get(target, property, receiver);
		},
	});
	assert.equal(isNonEmptyArray(array), true);
	assert.equal(reads, 1);
	assert.equal(isNonEmptyArray(new Uint8Array([0])), false);
	assert.equal(isNonEmptyArray([]), false);
	assert.equal(isNonEmptyArray({ get length() { throw new Error('Length should be checked only for arrays.'); } }), false);
});
