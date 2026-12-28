/* SPDX-License-Identifier: AGPL-3.0-only */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

import { STARTUP_GRAPH_REPORT_FILE } from '../../scripts/lib/startup-graph-budget.mjs';

export async function shellFixture(context: TestContext, routes: readonly string[] = ['en', 'embed/en']) {
	const outputRoot = await mkdtemp(join(tmpdir(), 'soundscaper-offline-shell-test-'));
	context.after(() => rm(outputRoot, { recursive: true, force: true }));
	await Promise.all([
		fixtureFile(outputRoot, 'index.html', '<!doctype html><title>Root</title>'),
		...routes.map((route) => fixtureFile(outputRoot, `${route}/index.html`, `<!doctype html><title>${route}</title>`)),
		fixtureFile(outputRoot, 'assets/application-abc.js', 'export const application = 1;'),
		fixtureFile(outputRoot, 'assets/core-font.woff2', 'font'),
		fixtureFile(outputRoot, 'assets/core-icon.png', 'image'),
		fixtureFile(outputRoot, 'assets/shared.js', 'export const shared = 1;'),
		fixtureFile(outputRoot, 'assets/output-worklet.js', 'self.onmessage = () => undefined;'),
		fixtureFile(outputRoot, 'assets/plugin.ny', 'return s;'),
		fixtureFile(outputRoot, 'assets/runtime-codec.wasm', 'wasm'),
		fixtureFile(outputRoot, 'assets/soundscaper-core.js', 'export const soundscaper = 1;'),
		fixtureFile(outputRoot, 'assets/framescaper-core.js', 'export const framescaper = 1;'),
		fixtureFile(outputRoot, 'assets/motionscaper-core.js', 'export const motionscaper = 1;'),
		fixtureFile(outputRoot, 'assets/optional-dialog.js', 'export const optional = 1;'),
		fixtureFile(outputRoot, 'assets/application-abc.js.map', '{}'),
		...['soundscaper', 'framescaper'].flatMap((productId) => ['wide', 'narrow'].map((formFactor) => (
			fixtureFile(outputRoot, `install-screenshots/${productId}-${formFactor}.png`, `${productId} ${formFactor}`)
		))),
		fixtureFile(outputRoot, 'logo/framescaper.svg', '<svg viewBox="0 0 1 1" />'),
		fixtureFile(outputRoot, 'logo/soundscaper.svg', '<svg viewBox="0 0 1 1" />'),
		fixtureFile(outputRoot, 'logo/lightscaper.svg', '<svg viewBox="0 0 1 1" />'),
		fixtureFile(outputRoot, 'logo/mindscaper.svg', '<svg viewBox="0 0 1 1" />'),
		fixtureFile(outputRoot, 'logo/motionscaper.svg', '<svg viewBox="0 0 1 1" />'),
		fixtureFile(outputRoot, '_headers', 'test headers'),
		fixtureFile(outputRoot, STARTUP_GRAPH_REPORT_FILE, '{"product":"soundscaper","graphs":{}}'),
		fixtureFile(outputRoot, '.offline-build-manifest.json', JSON.stringify({
			'index.html': {
				file: 'assets/application-abc.js',
				isEntry: true,
				imports: ['_shared.js'],
				dynamicImports: [
					'src/soundscaper/ui/SoundscaperAudioEditorBootstrap.tsx',
					'src/framescaper/ui/FramescaperAudioEditorBootstrap.tsx',
					'src/motionscaper/MotionscaperBootstrap.tsx',
				],
			},
			'_shared.js': {
				file: 'assets/shared.js',
				assets: [
					'assets/core-font.woff2',
					'assets/core-icon.png',
					'assets/output-worklet.js',
					'assets/plugin.ny',
					'assets/runtime-codec.wasm',
				],
			},
			'src/soundscaper/ui/SoundscaperAudioEditorBootstrap.tsx': {
				file: 'assets/soundscaper-core.js', imports: ['_shared.js'], isDynamicEntry: true,
				dynamicImports: ['_optional.js'],
			},
			'src/framescaper/ui/FramescaperAudioEditorBootstrap.tsx': {
				file: 'assets/framescaper-core.js', imports: ['_shared.js'], isDynamicEntry: true,
			},
			'src/motionscaper/MotionscaperBootstrap.tsx': {
				file: 'assets/motionscaper-core.js', imports: ['_shared.js'], isDynamicEntry: true,
			},
			'_optional.js': { file: 'assets/optional-dialog.js', isDynamicEntry: true },
		})),
	]);
	return outputRoot;
}

export async function fixtureFile(root: string, relativePath: string, contents: string | Buffer) {
	const path = join(root, relativePath);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, contents);
}
