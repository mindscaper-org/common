/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

import { BUILT_PRODUCT_ID, resolveApplicationRoute, resolveWebRoute } from '../src/common/site/route.js';

test('a bundle built without the product define serves Soundscaper', () => {
	assert.equal(BUILT_PRODUCT_ID, 'soundscaper');
});

test('Soundscaper admits its published editor paths and their directory aliases', () => {
	assert.deepEqual(resolveWebRoute('/en/', 'soundscaper'), { productId: 'soundscaper', locale: 'en', embedded: false });
	assert.deepEqual(resolveWebRoute('/de/', 'soundscaper'), { productId: 'soundscaper', locale: 'de', embedded: false });
	assert.deepEqual(resolveWebRoute('/embed/de/', 'soundscaper'), { productId: 'soundscaper', locale: 'de', embedded: true });
	assert.deepEqual(resolveWebRoute('/embed/de', 'soundscaper'), { productId: 'soundscaper', locale: 'de', embedded: true });
	assert.deepEqual(resolveWebRoute('/pt-BR/index.html', 'soundscaper'), { productId: 'soundscaper', locale: 'pt-BR', embedded: false });
	assert.deepEqual(resolveWebRoute('/%64e/', 'soundscaper'), { productId: 'soundscaper', locale: 'de', embedded: false });
	assert.deepEqual(resolveWebRoute('/', 'soundscaper'), { productId: 'soundscaper', locale: 'en', embedded: false });
});

test('privacy paths retain their locale and select the dialog-only route', () => {
	assert.deepEqual(resolveWebRoute('/privacy/en/', 'soundscaper'), {
		productId: 'soundscaper', locale: 'en', embedded: false, privacyPolicy: true,
	});
	assert.deepEqual(resolveWebRoute('/privacy/de/', 'framescaper'), {
		productId: 'framescaper', locale: 'de', embedded: false, privacyPolicy: true,
	});
});

test('a Framescaper build serves Framescaper from the origin root', () => {
	// On framescaper.org the first segment is the locale: there is no product
	// segment to read, so the built product is the only authority.
	assert.deepEqual(resolveWebRoute('/en/', 'framescaper'), { productId: 'framescaper', locale: 'en', embedded: false });
	assert.deepEqual(resolveWebRoute('/de/', 'framescaper'), { productId: 'framescaper', locale: 'de', embedded: false });
	assert.deepEqual(resolveWebRoute('/embed/de/', 'framescaper'), { productId: 'framescaper', locale: 'de', embedded: true });
	assert.deepEqual(resolveWebRoute('/', 'framescaper'), { productId: 'framescaper', locale: 'en', embedded: false });
});

test('a Framescaper build never resolves the other product from a path segment', () => {
	const route = resolveWebRoute('/soundscaper/en/', 'framescaper');
	assert.equal(route.productId, 'framescaper');
});

test('the built product decides the desktop route', async () => {
	const route = await resolveApplicationRoute({
		scapeDesktop: { v1: { getEnvironment: async () => ({ locale: 'de' }) } },
	});
	assert.deepEqual(route, {
		productId: 'soundscaper',
		locale: 'de',
		direction: 'ltr',
		embedded: true,
		desktop: true,
	});
});

test('a failed desktop locale query still opens the editor with the bundled language', async () => {
	const route = await resolveApplicationRoute({
		scapeDesktop: { v1: { getEnvironment: async () => { throw new Error('Desktop settings are unavailable'); } } },
	});
	assert.deepEqual(route, { productId: 'soundscaper', locale: 'en', direction: 'ltr', embedded: true, desktop: true });
});

test('a Soundscaper shell rejects paths it does not serve', async () => {
	for (const pathname of [
		'/framescaper/en/', '/framescaper/embed/de/', '/missing', '/en/missing/',
		'/embed/en/missing/', '/embed/', '/kl/', '/sv/', '/privacy/fr/',
		'/embed/privacy/de/', '/privacy/de/missing/', '/download/', '/docs/',
		'/assets/missing.js', '/%invalid/',
	]) {
		assert.equal(resolveWebRoute(pathname, 'soundscaper'), null, pathname);
		assert.equal(await resolveApplicationRoute({ location: { pathname } }), null, pathname);
	}
});

test('the application route carries the privacy dialog-only route without an editor surface', async () => {
	const route = await resolveApplicationRoute({ location: { pathname: '/privacy/de/' } });
	assert.deepEqual(route, {
		productId: 'soundscaper',
		locale: 'de',
		direction: 'ltr',
		embedded: false,
		desktop: false,
		privacyPolicy: true,
	});
});

test('the root path still redirects to the default locale', async () => {
	const replaced = [];
	await resolveApplicationRoute({ location: { pathname: '/', replace: (target) => replaced.push(target) } });
	assert.deepEqual(replaced, ['/en/']);
});

test('the default locale redirect preserves launch parameters and the document fragment', async () => {
	const replaced = [];
	await resolveApplicationRoute({ location: {
		pathname: '/', search: '?project=field-recording&source=library', hash: '#timeline',
		replace: (target) => replaced.push(target),
	} });
	assert.deepEqual(replaced, ['/en/?project=field-recording&source=library#timeline']);
});

test('a Framescaper bundle resolves its own product without a path segment', async () => {
	globalThis.__SCAPE_PRODUCT__ = 'framescaper';
	try {
		const module = await import('../src/common/site/route.js?built=framescaper');
		assert.equal(module.BUILT_PRODUCT_ID, 'framescaper');
		const route = await module.resolveApplicationRoute({ location: { pathname: '/de/' } });
		assert.equal(route.productId, 'framescaper');
		assert.equal(route.locale, 'de');
		assert.equal(route.embedded, false);
	} finally {
		delete globalThis.__SCAPE_PRODUCT__;
	}
});

test('only Soundscaper builds carry the strict Soundscaper document resolver in their application entry', async () => {
	const identifier = '\0application-route-probe';
	const routePath = fileURLToPath(new URL('../src/common/site/route.js', import.meta.url));
	for (const product of ['framescaper', 'soundscaper']) {
		const bundle = await rolldown({
			input: identifier,
			transform: { define: { __SCAPE_PRODUCT__: JSON.stringify(product) } },
			external: id => id.endsWith('transfer-page-entry.ts'),
			plugins: [{
				name: 'application-route-probe',
				resolveId: id => id === identifier ? identifier : null,
				load: id => id === identifier ? `export { resolveApplicationRoute } from ${JSON.stringify(routePath)};` : null,
			}],
		});
		try {
			const { output } = await bundle.generate({ format: 'es', minify: true });
			const entry = output.find(asset => asset.type === 'chunk' && asset.isEntry);
			assert.ok(entry);
			const includesResolver = Object.entries(entry.modules).some(([path, module]) => (
				path.endsWith('soundscaper-document-route.ts') && module.renderedLength > 0
			));
			assert.equal(includesResolver, product === 'soundscaper');
		} finally {
			await bundle.close();
		}
	}
});
