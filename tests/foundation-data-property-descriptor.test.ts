/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isDataPropertyDescriptor, isEnumerableDataPropertyDescriptor } from '../src/common/foundation/data-property-descriptor.ts';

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
