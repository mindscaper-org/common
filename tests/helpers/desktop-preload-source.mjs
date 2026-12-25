/* SPDX-License-Identifier: AGPL-3.0-only */

import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let bundle = null;
const preloadPath = fileURLToPath(new URL('../../desktop/preload.mjs', import.meta.url));
const runtimeImport = /^\.\/project-library-runtime\/(?:desktop|src\/common\/editor)\/[\w-]+\.js$/;

/** Returns the maintained source beside or relative to the raw desktop preload. */
export function desktopPreloadSourceSpecifier(specifier) {
	if (!runtimeImport.test(specifier)) return null;
	return specifier.replace('./project-library-runtime/desktop/', './')
		.replace('./project-library-runtime/src/', '../src/').replace(/\.js$/u, '.ts');
}

/** Evaluate the same bundled sandbox entry that the packaged desktop executes. */
export async function readDesktopPreloadSource(transformedSource = null) {
	const options = {
		...(typeof transformedSource === 'string'
			? { stdin: { contents: transformedSource, resolveDir: dirname(preloadPath), sourcefile: preloadPath } }
			: { entryPoints: [preloadPath] }),
		bundle: true, write: false, format: 'cjs', platform: 'node', external: ['electron'],
		banner: { js: 'globalThis.window ??= { addEventListener() {} };' },
		plugins: [{
			name: 'desktop-preload-runtime-source',
			setup(builder) {
				builder.onResolve({ filter: runtimeImport }, (args) => ({
					path: resolve(dirname(preloadPath), desktopPreloadSourceSpecifier(args.path)),
				}));
			},
		}],
	};
	if (typeof transformedSource === 'string') return build(options).then(result => result.outputFiles[0].text);
	bundle ??= build(options).then(result => result.outputFiles[0].text);
	return bundle;
}
