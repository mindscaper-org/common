import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const COMPOSITOR_PATH = 'common/editor/ui/video-preview-compositor.js';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** @satisfies {import('esbuild').BuildOptions} */
const COMPOSITOR_BUILD_OPTIONS = {
	absWorkingDir: ROOT,
	entryPoints: [`src/${COMPOSITOR_PATH}`],
	bundle: true,
	write: false,
	format: 'esm',
	target: 'es2022',
	metafile: true,
	logOverride: { 'unsupported-dynamic-import': 'error' },
};
/** @type {Promise<import('esbuild').BuildResult<typeof COMPOSITOR_BUILD_OPTIONS>> | undefined} */
let compositorBundle;

/** Serve the production compositor with its browser dependencies bundled. */
export async function videoPreviewSourceResponse(pathname, routeRoot) {
	const prefix = `${routeRoot}/source/`;
	if (!pathname.startsWith(prefix)) return null;
	if (pathname !== `${prefix}${COMPOSITOR_PATH}`) {
		throw new Error(`Unregistered video preview source module ${pathname.slice(prefix.length)}.`);
	}
	const { outputFiles } = await loadVideoPreviewCompositorBundle();
	return { body: outputFiles[0].text, contentType: 'text/javascript' };
}

export function loadVideoPreviewCompositorBundle() {
	return compositorBundle ??= build(COMPOSITOR_BUILD_OPTIONS);
}
