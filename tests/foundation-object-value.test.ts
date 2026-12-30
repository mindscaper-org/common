/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isObjectValue } from '../src/common/foundation/object-value.ts';

test('object admission accepts arrays and other non-null objects without inspecting them', () => {
	const proxy = Proxy.revocable({}, {});
	proxy.revoke();
	for (const value of [{}, [], new Date(0), new Uint8Array(0), Object.create(null), proxy.proxy]) {
		assert.equal(isObjectValue(value), true);
	}
	for (const value of [null, undefined, false, 0, 0n, '', Symbol(), () => 1]) {
		assert.equal(isObjectValue(value), false);
	}
});

function describe(value: { label: string } | (() => string) | null): string {
	if (isObjectValue(value)) return value.label;
	if (typeof value === 'function') return value();
	return 'absent';
}

test('object narrowing supports the object branch and preserves a callable alternative', () => {
	assert.equal(describe({ label: 'object' }), 'object');
	assert.equal(describe(() => 'callable'), 'callable');
	assert.equal(describe(null), 'absent');
});
