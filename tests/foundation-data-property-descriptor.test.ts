/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
	ownDataDescriptor,
	ownEnumerableDataDescriptor,
	isDataPropertyDescriptor,
	isEnumerableDataPropertyDescriptor,
} from '../src/common/foundation/data-property-descriptor.ts';

test('own data descriptors remain data descriptors when the value is undefined', () => {
	const value = { visible: undefined };
	Object.defineProperty(value, 'hidden', { value: 1 });
	Object.defineProperty(value, 'accessor', { enumerable: true, get() { throw new Error('Value was read'); } });

	const visible = Object.getOwnPropertyDescriptor(value, 'visible');
	const hidden = Object.getOwnPropertyDescriptor(value, 'hidden');
	const accessor = Object.getOwnPropertyDescriptor(value, 'accessor');
	assert.equal(isDataPropertyDescriptor(visible), true);
	assert.equal(isEnumerableDataPropertyDescriptor(visible), true);
	assert.equal(isDataPropertyDescriptor(hidden), true);
	assert.equal(isEnumerableDataPropertyDescriptor(hidden), false);
	assert.equal(isDataPropertyDescriptor(accessor), false);
	assert.equal(isEnumerableDataPropertyDescriptor(accessor), false);
	assert.equal(isDataPropertyDescriptor(undefined), false);
	assert.equal(isEnumerableDataPropertyDescriptor(undefined), false);
});

test('data descriptor checks reject an inherited value field', () => {
	const descriptor: PropertyDescriptor = { enumerable: true };
	Object.setPrototypeOf(descriptor, { value: 1 });
	assert.equal(isDataPropertyDescriptor(descriptor), false);
	assert.equal(isEnumerableDataPropertyDescriptor(descriptor), false);
});

test('descriptor reads reflect own properties once without invoking getters', () => {
	const key = Symbol('value');
	const target = Object.create({ inherited: 2 }) as Record<PropertyKey, unknown>;
	Object.defineProperties(target, {
		[key]: { value: undefined, enumerable: true },
		hidden: { value: 3 },
		accessor: { enumerable: true, get() { assert.fail('Unexpected accessor read'); } },
	});
	const reads: PropertyKey[] = [];
	const record = new Proxy(target, {
		getOwnPropertyDescriptor(object, property) {
			reads.push(property);
			return Reflect.getOwnPropertyDescriptor(object, property);
		},
	});

	assert.deepEqual(ownDataDescriptor(record, key), Object.getOwnPropertyDescriptor(target, key));
	assert.equal(ownDataDescriptor(record, 'hidden')?.value, 3);
	assert.equal(ownDataDescriptor(record, 'inherited'), undefined);
	assert.equal(ownDataDescriptor(record, 'accessor'), undefined);
	assert.deepEqual(ownEnumerableDataDescriptor(record, key), Object.getOwnPropertyDescriptor(target, key));
	assert.equal(ownEnumerableDataDescriptor(record, 'hidden'), undefined);
	assert.equal(ownEnumerableDataDescriptor(record, 'accessor'), undefined);
	assert.equal(ownEnumerableDataDescriptor(record, 'missing'), undefined);
	assert.deepEqual(reads, [key, 'hidden', 'inherited', 'accessor', key, 'hidden', 'accessor', 'missing']);
});

test('descriptor reads preserve reflection failures by identity', () => {
	const failure = new Error('Reflection refused');
	const proxy = new Proxy({}, { getOwnPropertyDescriptor() { throw failure; } });
	for (const read of [ownDataDescriptor, ownEnumerableDataDescriptor]) {
		assert.throws(() => read(proxy, 'value'), error => error === failure);
		assert.throws(() => read(null, 'value'), TypeError);
		assert.deepEqual(read('ab', 0), { value: 'a', writable: false, enumerable: true, configurable: false });
	}
});
