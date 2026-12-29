/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { captureTestProperty, restoreTestProperty } from './helpers/test-property-override.ts';

test('a captured test property restores its original descriptor without invoking accessors', () => {
	const target = {};
	const property = Symbol('test property');
	const original = { configurable: true, enumerable: true, get: () => assert.fail('Unexpected getter call') };
	Object.defineProperty(target, property, original);
	const restore = captureTestProperty(target, property);
	Object.defineProperty(target, property, { configurable: true, value: 'temporary' });
	restore();
	assert.deepEqual(Object.getOwnPropertyDescriptor(target, property), { ...original, set: undefined });
});

test('restoring an absent own property exposes the inherited property again', () => {
	const target = Object.create({ value: 'inherited' }) as { value: string };
	Object.defineProperty(target, 'value', { configurable: true, value: 'temporary' });
	restoreTestProperty(target, 'value', undefined);
	assert.equal(Object.hasOwn(target, 'value'), false);
	assert.equal(target.value, 'inherited');
});
