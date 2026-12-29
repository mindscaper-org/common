/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createFixtureArray, createFixtureBytes, createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

test('fixture arrays visit each index once in order and retain distinct entries', () => {
	const visits: number[] = [];
	const items = createFixtureArray(3.5, (index) => {
		visits.push(index);
		return { index };
	});

	assert.deepEqual(visits, [0, 1, 2]);
	assert.deepEqual(items, [{ index: 0 }, { index: 1 }, { index: 2 }]);
	assert.notEqual(items[0], items[1]);
	assert.deepEqual(createFixtureArray(-1, () => assert.fail('Unexpected entry')), []);
});

test('sample and byte fixtures preserve their typed array conversion', () => {
	const source = [1 / 3, -0, -1.75, 257.5];
	assert.deepEqual(createFixtureSamples(source.length, index => source[index]), Float32Array.of(...source));
	assert.deepEqual(createFixtureBytes(source.length, index => source[index]), Uint8Array.of(...source));
});
