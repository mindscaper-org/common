/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { publishedTranslationOrigin } from '../src/common/i18n/community-translations.ts';

test('origin describes the displayed translation and does not credit retired catalog entries', () => {
	const baseline = { key: 'ready', source: 'Ready', baselineText: 'Bereit', baselineEntry: null };
	assert.equal(publishedTranslationOrigin(baseline), 'missing');
	assert.equal(publishedTranslationOrigin({ ...baseline, baselineText: 'Ready' }), 'missing');
	for (const [input, input2, expected] of [
		['human', 'Old source', 'missing'],
		['machine', 'Ready', 'machine'],
		['audacity', 'Ready', 'audacity'],
		['human', 'Ready', 'human'],
	] as const) {
		assert.equal(publishedTranslationOrigin({ ...baseline, baselineEntry: [input, input2, 'Bereit'] }), expected);
	}
});

test('a reviewed translation equal to English still retains its human origin', () => {
	assert.equal(publishedTranslationOrigin({ key: 'ready', source: 'Ready', baselineText: 'Ready',
		baselineEntry: ['human', 'Ready', 'Ready'] }), 'human');
	assert.equal(publishedTranslationOrigin(undefined), 'missing');
});
