/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { sameJsonRepresentation } from '../src/common/foundation/json-representation.ts';

test('JSON representation comparison preserves property order and JSON omissions', () => {
	assert.equal(sameJsonRepresentation({ a: 1, b: 2 }, { b: 2, a: 1 }), false);
	assert.equal(sameJsonRepresentation({ a: 1, skipped: undefined }, { a: 1 }), true);
	assert.equal(sameJsonRepresentation([undefined], [null]), true);
	assert.equal(sameJsonRepresentation(undefined, () => undefined), true);
});

test('JSON representation comparison serializes left to right and propagates failure', () => {
	const calls: string[] = [];
	const right = { toJSON() { calls.push('right'); return 1; } };
	const left = { toJSON() { calls.push('left'); return 1; } };
	assert.equal(sameJsonRepresentation(left, right), true);
	assert.deepEqual(calls, ['left', 'right']);

	calls.length = 0;
	const error = new Error('failed to serialize');
	assert.throws(
		() => sameJsonRepresentation({ toJSON(): never { throw error; } }, right),
		failure => failure === error,
	);
	assert.deepEqual(calls, []);
});
