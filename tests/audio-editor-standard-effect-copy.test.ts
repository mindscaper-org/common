/* SPDX-License-Identifier: AGPL-3.0-only */

import { GERMAN_COPY } from './helpers/translation-catalogs.ts';

import assert from 'node:assert/strict';
import test from 'node:test';

import { ENGLISH_COPY } from '../src/common/i18n/catalogs.js';
import { canonicalCopyValue, effectCardCopyKey } from '../src/common/i18n/canonical-extras.js';
import { localizedValue } from '../src/common/i18n/locale.js';

// The JavaScript resolver accepts catalog objects; its inferred signature
// describes only the string default. Keep that runtime boundary in this test.
const resolveCanonicalCopy = canonicalCopyValue;

test('standard effect card titles resolve from the English source and German JSON catalog', () => {
	for (const [title, german] of [
		['Notch filter', 'Kerbfilter'],
		['Shelf filter', 'Shelving-Filter'],
		['Modulation', 'Modulation'],
		['Carrier', 'Trägersignal'],
		['Vocoder', 'Vocoder'],
	]) {
		const key = effectCardCopyKey(title);
		for (const [locale, expected, catalog] of [['en', title, ENGLISH_COPY], ['de', german, GERMAN_COPY]] as const) {
			assert.equal(catalog[key], expected, `${locale}: ${title}`);
			assert.equal(resolveCanonicalCopy(key, locale), title, 'a locale name alone uses the English source');
			assert.equal(resolveCanonicalCopy(key, catalog), expected, 'resolved catalog objects preserve the same card copy');
		}
	}
	const carrierKey = effectCardCopyKey('Carrier');
	assert.equal(resolveCanonicalCopy(carrierKey, { [carrierKey]: 'External carrier' }), 'External carrier',
		'custom catalogs can localize the new carrier card');
});

test('localized control labels prefer a regional translation, then their language, then English', () => {
	const label = {
		en: ENGLISH_COPY.effectParamHighpassFilterFrequency,
		de: GERMAN_COPY.effectParamHighpassFilterFrequency,
		'de-CH': 'Grenzfrequenz (Schweiz)',
	};
	for (const [input, expected] of [
		['de_CH', 'Grenzfrequenz (Schweiz)'],
		['de-AT', 'Grenzfrequenz'],
		['en-GB', 'Cutoff frequency'],
		['fr-CA', 'Cutoff frequency'],
		['invalid_locale_tag', 'Cutoff frequency'],
	] as const) {
		assert.equal(localizedValue(label, input), expected);
	}
});

test('locale-independent parameter labels and numeric phase values remain readable', () => {
	assert.equal(localizedValue('Q', 'de-DE'), 'Q');
	assert.equal(localizedValue(0, 'de-DE'), '0');
	assert.equal(localizedValue(null, 'de-DE'), '');
	assert.equal(localizedValue(undefined, 'de-DE'), '');
});
