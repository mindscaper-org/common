/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { arrayOrEmpty, isNonEmptyArray } from '../src/common/foundation/array-admission.ts';
import { requireArray, requireRecordArray } from '../src/common/foundation/required-value.ts';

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

test('required arrays and records preserve native array mapping and labeled errors', () => {
	const source = new Array<unknown>(3);
	const record = Object.freeze({});
	source[1] = record;
	assert.equal(requireArray(source, 'Items'), source);
	const records = requireRecordArray(source, 'Items');
	assert.equal(records.length, source.length);
	assert.equal(0 in records, false);
	assert.equal(records[1], record);
	assert.equal(2 in records, false);

	const subclass = class extends Array<unknown> {};
	assert.ok(requireRecordArray(new subclass(record), 'Items') instanceof subclass);
	assert.throws(() => requireRecordArray({ 0: record, length: 1 }, 'Items'), {
		name: 'TypeError', message: 'Items must be an array.',
	});
	assert.throws(() => requireRecordArray([record, 1], 'Items'), {
		name: 'TypeError', message: 'Items[1] must be an object.',
	});
});
