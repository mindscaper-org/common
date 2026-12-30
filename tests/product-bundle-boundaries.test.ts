/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { enforceProductBundleBoundaries } from '../scripts/lib/check-module-product-bundle.ts';
import { readProductRendererApprovals } from '../scripts/lib/check-module-product-policy.ts';
import { parseModulePolicy } from '../scripts/lib/module-policy.ts';
import { resolveRelativeModule, staticRelativeDependencies } from './helpers/eager-chunk-group-crossings.ts';

const policy = parseModulePolicy({ schemaVersion: 1, modules: [
	{ id: 'soundscaper', sourcePrefixes: ['src/soundscaper/'] },
	{ id: 'framescaper', sourcePrefixes: ['src/framescaper/'] },
	{ id: 'lightscaper', sourcePrefixes: ['src/lightscaper/', 'src/common/editor/ui/lightscaper/'] },
	{ id: 'motionscaper', sourcePrefixes: ['src/motionscaper/'] },
] });

const approved = 'src/framescaper/photo-handoff.ts';
const lightPanel = 'src/common/editor/ui/lightscaper/Library.tsx';
const motionPrivate = 'src/motionscaper/scene.ts';

function slot(moduleId: string) {
	return { type: 'chunk' as const, fileName: 'assets/lazy.js', modules: { [moduleId]: {} } };
}

void test('the output hook checks every lazy chunk using the canonical owner, including product UI under common', () => {
	for (const product of ['soundscaper', 'framescaper', 'lightscaper', 'motionscaper'] as const) {
		const plugin = enforceProductBundleBoundaries('/checkout', policy, product, [], 'renderer');
		const run = plugin.generateBundle.handler;
		assert.doesNotThrow(() => run({}, { own: slot(`/checkout/src/${product}/bootstrap.ts`) }));
		const path = product === 'lightscaper' ? motionPrivate : lightPanel;
		assert.throws(() => run({}, { lazy: slot(`/checkout/${path}?commonjs-proxy`) }), {
			message: `${product} renderer chunk assets/lazy.js contains unapproved peer module ${path}.`,
		});
	}
});

void test('renderer exceptions are path-specific and do not admit peer code in a worker', () => {
	const renderer = enforceProductBundleBoundaries('C:\\checkout', policy, 'lightscaper', [approved], 'renderer');
	assert.doesNotThrow(() => renderer.generateBundle.handler({}, { lazy: slot('C:\\checkout\\src\\framescaper\\photo-handoff.ts?raw') }));
	assert.throws(() => renderer.generateBundle.handler({}, { lazy: slot('C:/checkout/src/framescaper/nested/photo-handoff.ts') }), /unapproved peer module/u);
	const worker = enforceProductBundleBoundaries('C:\\checkout', policy, 'lightscaper', [], 'worker');
	assert.throws(() => worker.generateBundle.handler({}, { lazy: slot(`C:/checkout/${approved}`) }), /lightscaper worker chunk/u);
});

void test('nested playback used by Soundscaper handoff has only approved renderer dependencies', () => {
	const root = fileURLToPath(new URL('../', import.meta.url));
	const productPolicy = parseModulePolicy(JSON.parse(readFileSync(resolve(root, 'config/module-policy.json'), 'utf8')));
	const approvals = readProductRendererApprovals(productPolicy, 'soundscaper', 'browser');
	const { generateBundle } = enforceProductBundleBoundaries(root, productPolicy, 'soundscaper', approvals, 'renderer');
	const imported = ['editor-project-sequence-nested-playback.ts', 'editor-project-sequence-nested-retime.ts'].flatMap(name => {
		const path = resolve(root, 'src/framescaper', name);
		return [path, ...staticRelativeDependencies(readFileSync(path, 'utf8')).map(specifier => {
			const dependency = resolveRelativeModule(path, specifier);
			assert.ok(dependency, specifier);
			return dependency;
		})];
	});
	assert.doesNotThrow(() => generateBundle.handler({}, { handoff: {
		type: 'chunk', fileName: 'assets/handoff.js', modules: Object.fromEntries(imported.map(path => [path, {}])),
	} }));
});

void test('the Scape recovery renderer admits only the exact Soundscaper value reader', () => {
	const root = fileURLToPath(new URL('../', import.meta.url));
	const productPolicy = parseModulePolicy(JSON.parse(readFileSync(resolve(root, 'config/module-policy.json'), 'utf8')));
	const valueReader = resolve(root, 'src/soundscaper/editor-project-recovery-values.ts');
	assert.deepEqual(staticRelativeDependencies(readFileSync(valueReader, 'utf8')), []);
	for (const product of ['framescaper', 'lightscaper']) {
		for (const platform of ['browser', 'desktop'] as const) {
			const approvals = readProductRendererApprovals(productPolicy, product, platform);
			const { generateBundle } = enforceProductBundleBoundaries(root, productPolicy, product, approvals, 'renderer');
			assert.doesNotThrow(() => generateBundle.handler({}, { recovery: slot(valueReader) }));
			assert.throws(() => generateBundle.handler({}, { recovery: slot(`${valueReader}.unapproved.ts`) }), /unapproved peer module/u);
		}
	}
});
