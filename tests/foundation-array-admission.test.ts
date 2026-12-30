/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { arrayOrEmpty } from '../src/common/foundation/array-admission.ts';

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
