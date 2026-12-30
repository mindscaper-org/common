/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { isNonArrayObject } from '../src/common/foundation/non-array-object.ts';

test('object shape excludes arrays, null, and scalar values', () => {
	for (const value of [undefined, null, [], [1], '', 0, NaN, false, 1n, Symbol(), () => ({})]) {
		assert.equal(isNonArrayObject(value), false);
	}
	assert.equal(isNonArrayObject(runInNewContext('[]')), false);
});

test('object shape does not inspect prototypes or read properties', () => {
	const accessor = { get key() { throw new Error('Unexpected property read.'); } };
	const proxy = new Proxy(accessor, {
		getPrototypeOf() { throw new Error('Unexpected prototype read.'); },
		get() { throw new Error('Unexpected property read.'); },
	});
	for (const value of [{}, Object.create(null), new Date(), new Uint8Array(1), proxy, runInNewContext('({})')]) {
		assert.equal(isNonArrayObject(value), true);
	}
});
