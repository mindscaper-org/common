/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { requiredAudioSourceIdSet, requiredVideoSourceIdSet } from '../src/common/editor/controller/source/internal/required-source-admission.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

for (const kind of ['audio', 'video'] as const) {
	test(`required ${kind} sources read each saved identity once for a multi-source manifest`, () => {
		const inventoryIds = createFixtureArray(64, (index) => `source-${String(index)}`);
		let identityReads = 0;
		const sources = inventoryIds.map(id => ({
			get id() { identityReads += 1; return id; }, kind,
		}));
		const ids = inventoryIds.filter((_, index) => index % 4 === 1).reverse();
		const admit = kind === 'audio' ? requiredAudioSourceIdSet : requiredVideoSourceIdSet;
		const options = kind === 'audio' ? { requiredAudioSourceIds: ids } : { requiredVideoSourceIds: ids };
		assert.deepEqual([...admit({ sources }, options)], ids);
		assert.equal(identityReads, sources.length);

		const duplicate = { id: ids[1], kind };
		const wrongKind = { id: ids[2], kind: kind === 'audio' ? 'video' : 'audio' };
		const corrupt = sources.map(source => source.id === wrongKind.id ? wrongKind : source);
		assert.throws(() => admit({ sources: [...corrupt, duplicate] }, options), new RegExp(`${ids[1]} is unavailable`, 'u'));
		assert.throws(() => admit({ sources: corrupt }, options), new RegExp(`${ids[2]} must be ${kind}`, 'u'));
	});
}
