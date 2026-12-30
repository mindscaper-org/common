/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { isNonArrayObject, isRecordValue, nonArrayRecordOrNull } from '../src/common/foundation/non-array-object.ts';
import { requireRecordValue } from '../src/common/foundation/required-value.ts';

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

test('record admission returns the same non-array value without inspecting it', () => {
	const value = new Proxy({}, {
		get() { throw new Error('The record was read'); },
		getPrototypeOf() { throw new Error('The prototype was read'); },
	});
	assert.equal(isRecordValue(value), true);
	assert.equal(nonArrayRecordOrNull(value), value);
	const date = new Date();
	assert.equal(nonArrayRecordOrNull(date), date);
	assert.equal(isRecordValue(() => ({})), false);
	assert.equal(nonArrayRecordOrNull([]), null);
	assert.equal(nonArrayRecordOrNull(null), null);
});

test('required records retain object identity and preserve named errors', () => {
	const value = new Proxy(Object.create(null), {
		get() { throw new Error('Unexpected property read.'); },
		getPrototypeOf() { throw new Error('Unexpected prototype read.'); },
	});
	assert.equal(requireRecordValue(value, 'Metadata'), value);
	for (const invalid of [[], null, 0, 'value', () => ({})]) {
		assert.throws(() => requireRecordValue(invalid, 'Metadata'), {
			name: 'TypeError', message: 'Metadata must be an object.',
		});
	}
});
