/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	handleFreesoundPreviewRequest,
	handleFreesoundSearchRequest,
	handleFreesoundSoundRequest,
} from '../functions/api/freesound/_shared/handlers.ts';

import {
	normalizeFreesoundLicense,
	normalizeFreesoundSearch,
	normalizeFreesoundSound,
} from '../functions/api/freesound/_shared/contracts.ts';

const previewUrl = 'https://cdn.freesound.org/previews/123/123456_789-hq.ogg';
const waveformUrl = 'https://cdn.freesound.org/displays/123/123456_789_wave_bw_M.png';

function soundFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: 123456,
		name: 'Rain, close.ogg',
		tags: ['rain', 'field-recording'],
		description: 'A close recording of steady rain.',
		category: 'Sound effects',
		subcategory: 'Weather',
		created: '2026-04-16T20:07:11.145',
		license: 'http://creativecommons.org/licenses/by/4.0/',
		gen_ai_preference: 'no-additional-preferences',
		type: 'ogg',
		channels: 2,
		filesize: 4_096,
		duration: 12.25,
		samplerate: 48_000,
		username: 'field-recorder',
		md5: '0123456789abcdef0123456789abcdef',
		is_explicit: false,
		previews: { 'preview-hq-ogg': previewUrl },
		images: { waveform_m: waveformUrl },
		num_downloads: 42,
		avg_rating: 4.75,
		num_ratings: 8,
		...overrides,
	};
}

test('normalizes each displayed Freesound license to a stable owned contract', () => {
	assert.deepEqual(normalizeFreesoundLicense('Creative Commons 0'), {
		code: 'cc0',
		name: 'Creative Commons 0',
		url: 'https://creativecommons.org/publicdomain/zero/1.0/',
		requiresAttribution: false,
		commercialUseAllowed: true,
	});
	assert.equal(normalizeFreesoundLicense('Attribution').code, 'cc-by');
	assert.equal(normalizeFreesoundLicense('Attribution NonCommercial').code, 'cc-by-nc');
	assert.throws(() => normalizeFreesoundLicense('Sampling'), /unsupported license/u);
	assert.throws(() => normalizeFreesoundLicense('Sampling+'), /unsupported license/u);
});

test('normalizes Freesound deed URLs while preserving the attribution license version', () => {
	for (const [deed, code, name, canonical] of [
		['http://creativecommons.org/publicdomain/zero/1.0/', 'cc0', 'Creative Commons 0', 'https://creativecommons.org/publicdomain/zero/1.0/'],
		['http://creativecommons.org/licenses/by/3.0/', 'cc-by', 'Attribution 3.0', 'https://creativecommons.org/licenses/by/3.0/'],
		['https://creativecommons.org/licenses/by/4.0/', 'cc-by', 'Attribution 4.0', 'https://creativecommons.org/licenses/by/4.0/'],
		['http://creativecommons.org/licenses/by-nc/3.0/', 'cc-by-nc', 'Attribution NonCommercial 3.0', 'https://creativecommons.org/licenses/by-nc/3.0/'],
		['https://creativecommons.org/licenses/by-nc/4.0/', 'cc-by-nc', 'Attribution NonCommercial 4.0', 'https://creativecommons.org/licenses/by-nc/4.0/'],
	] as const) {
		const license = normalizeFreesoundLicense(deed);
		assert.equal(license.code, code);
		assert.equal(license.name, name);
		assert.equal(license.url, canonical);
	}
	assert.throws(
		() => normalizeFreesoundLicense('https://creativecommons.org/licenses/by/4.0/?redirect=evil'),
		/unsupported license/u,
	);
	assert.throws(
		() => normalizeFreesoundLicense('https://attacker.example/licenses/by/4.0/'),
		/unsupported license/u,
	);
	for (const deed of [
		'http://creativecommons.org/licenses/sampling/1.0/',
		'https://creativecommons.org/licenses/sampling+/1.0/',
	]) {
		assert.throws(() => normalizeFreesoundLicense(deed), /unsupported license/u);
	}
});

test('normalizes a sound without exposing the upstream preview URL', () => {
	const normalized = normalizeFreesoundSound(soundFixture());

	assert.deepEqual(normalized.sound, {
		id: 123456,
		name: 'Rain, close.ogg',
		pageUrl: 'https://freesound.org/s/123456/',
		creator: {
			username: 'field-recorder',
			pageUrl: 'https://freesound.org/people/field-recorder/',
		},
		description: 'A close recording of steady rain.',
		tags: ['rain', 'field-recording'],
		category: 'Sound effects',
		subcategory: 'Weather',
		createdAt: '2026-04-16T20:07:11.145',
		license: normalizeFreesoundLicense('http://creativecommons.org/licenses/by/4.0/'),
		generativeAiPreference: 'no-additional-preferences',
		explicit: false,
		durationSeconds: 12.25,
		originalFile: {
			format: 'ogg',
			channels: 2,
			byteLength: 4_096,
			sampleRate: 48_000,
			md5: '0123456789abcdef0123456789abcdef',
		},
		statistics: { downloads: 42, averageRating: 4.75, ratingCount: 8 },
		preview: { available: true, format: 'ogg', quality: 'high', approximateBitrateKbps: 192 },
		waveform: {
			available: true,
			url: '/api/freesound/sounds/123456/waveform?asset=789&source=cdn',
		},
	});
	assert.equal(normalized.previewUrl.href, previewUrl);
	assert.equal(normalized.waveformUrl?.href, waveformUrl);
	assert.doesNotMatch(JSON.stringify(normalized.sound), /cdn\.freesound/u);
});

test('omits unavailable or untrusted waveform images while retaining the sound', () => {
	const unavailable = normalizeFreesoundSound(soundFixture({ images: {} }));
	assert.deepEqual(unavailable.sound.waveform, { available: false, url: null });
	assert.equal(unavailable.waveformUrl, null);
	const legacy = normalizeFreesoundSound(soundFixture({
		images: { waveform_m: 'https://freesound.org/data/displays/123/123456_789_wave_bw_M.png' },
	}));
	assert.equal(legacy.sound.waveform.url, '/api/freesound/sounds/123456/waveform?asset=789&source=site');
	for (const url of [
		'https://attacker.example/displays/123/123456_789_wave_bw_M.png',
		'https://cdn.freesound.org.evil.example/displays/123/123456_789_wave_bw_M.png',
		'https://cdn.freesound.org/displays/999/123456_789_wave_bw_M.png',
		'https://cdn.freesound.org/displays/123/999999_789_wave_bw_M.png',
		'https://cdn.freesound.org/displays/123/123456_789_wave_M.png',
		'https://cdn.freesound.org/displays/123/123456_789_spec_M.jpg',
		'https://cdn.freesound.org/displays/123/123456_789_wave_bw_M.png?redirect=evil',
	]) {
		const normalized = normalizeFreesoundSound(soundFixture({ images: { waveform_m: url } }));
		assert.deepEqual(normalized.sound.waveform, { available: false, url: null });
		assert.equal(normalized.waveformUrl, null);
		assert.equal(normalized.previewUrl.href, previewUrl);
	}
});

test('invalid optional waveform containers or values do not remove an otherwise valid result', () => {
	for (const images of ['invalid', [], { waveform_m: true }, { waveform_m: 'not a URL' }]) {
		const normalized = normalizeFreesoundSound(soundFixture({ images }));
		assert.deepEqual(normalized.sound.waveform, { available: false, url: null });
		assert.equal(normalized.waveformUrl, null);
		assert.equal(normalized.sound.preview.available, true);
	}
});

test('rejects malformed sound fields and preview URLs outside the Freesound CDN', () => {
	assert.throws(
		() => normalizeFreesoundSound(soundFixture({ duration: Number.NaN })),
		/duration/u,
	);
	assert.throws(
		() => normalizeFreesoundSound(soundFixture({ previews: {
			'preview-hq-ogg': 'https://attacker.example/audio.ogg',
		} })),
		/preview URL/u,
	);
	assert.throws(
		() => normalizeFreesoundSound(soundFixture({ tags: new Array(201).fill('tag') })),
		/tags/u,
	);
});

test('normalizes a bounded search page and derives pagination locally', () => {
	const normalized = normalizeFreesoundSearch({
		count: 21,
		next: 'https://freesound.org/apiv2/search/?page=2&token=must-not-leak',
		previous: null,
		results: [soundFixture()],
	}, { query: 'rain', page: 1, pageSize: 20 });

	assert.equal(normalized.query, 'rain');
	assert.equal(normalized.totalCount, 21);
	assert.equal(normalized.totalPages, 2);
	assert.equal(normalized.hasNextPage, true);
	assert.equal(normalized.hasPreviousPage, false);
	assert.equal(normalized.results.length, 1);
	assert.doesNotMatch(JSON.stringify(normalized), /token=must-not-leak/u);
});

test('search pages omit legacy Sampling and Sampling+ records without hiding allowed sounds', () => {
	const normalized = normalizeFreesoundSearch({
		count: 4,
		results: [
			soundFixture(),
			soundFixture({ license: 'Sampling' }),
			soundFixture({ license: 'Sampling+' }),
			soundFixture({ license: 'https://creativecommons.org/licenses/sampling+/1.0/' }),
		],
	}, { query: 'rain', page: 1, pageSize: 20 });

	assert.equal(normalized.results.length, 1);
	assert.equal(normalized.results[0]?.license.code, 'cc-by');
});

test('rejects oversized or structurally invalid search responses', () => {
	assert.throws(
		() => normalizeFreesoundSearch({ count: 1, results: 'not-an-array' }, {
			query: '', page: 1, pageSize: 20,
		}),
		/results/u,
	);
	assert.throws(
		() => normalizeFreesoundSearch({ count: 21, results: new Array(21).fill(soundFixture()) }, {
			query: '', page: 1, pageSize: 20,
		}),
		/page size/u,
	);
});

test('Pages Wrangler configuration omits the Worker-only secrets declaration', () => {
	const configuration = JSON.parse(
		readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
	) as Readonly<Record<string, unknown>>;

	assert.equal(Object.hasOwn(configuration, 'secrets'), false);
});

test('search, sound detail and audio preview survive invalid optional waveform metadata', async () => {
	const sound = soundFixture({ images: { waveform_m: 'https://example.invalid/optional.png' } });
	const called: string[] = [];
	const context = (path: string) => ({
		request: new Request(`https://soundscaper.org${path}`),
		params: { id: '123456' },
		env: { FREESOUND_API_KEY: 'test-key' },
	});
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = new Request(input, init).url;
		called.push(url);
		if (url.startsWith('https://freesound.org/apiv2/search/')) return Response.json({ count: 1, results: [sound] });
		if (url.startsWith('https://freesound.org/apiv2/sounds/123456/?fields=')) return Response.json(sound);
		assert.equal(url, previewUrl);
		return new Response('OggS', { headers: { 'Content-Type': 'audio/ogg' } });
	};
	const handlers = [
		[handleFreesoundSearchRequest, '/api/freesound/search?q=rain'],
		[handleFreesoundSoundRequest, '/api/freesound/sounds/123456'],
	] as const;
	for (const [handle, path] of handlers) {
		const response = await handle(context(path), { fetchImpl });
		assert.equal(response.status, 200);
		const body = await response.text();
		assert.doesNotMatch(body, /example\.invalid/u);
		type Result = { id: number; license: { code: string }; waveform: unknown };
		const { data } = JSON.parse(body) as { data: { results: Result[] } | Result };
		const result = 'results' in data ? data.results[0] : data;
		assert.ok(result);
		assert.equal(result.id, 123456);
		assert.equal(result.license.code, 'cc-by');
		assert.deepEqual(result.waveform, { available: false, url: null });
	}
	const preview = await handleFreesoundPreviewRequest(context('/api/freesound/sounds/123456/preview'), { fetchImpl });
	assert.equal(preview.status, 200);
	assert.equal(await preview.text(), 'OggS');
	assert.equal(called.length, 4);
	assert.equal(called.at(-1), previewUrl);
});
