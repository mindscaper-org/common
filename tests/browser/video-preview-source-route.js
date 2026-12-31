import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const COMPOSITOR_PATH = 'common/editor/ui/video-preview-compositor.js';
let compositorBundle;

/** Serve the production compositor with its browser dependencies bundled. */
export async function videoPreviewSourceResponse(pathname, routeRoot) {
	const prefix = `${routeRoot}/source/`;
	if (!pathname.startsWith(prefix)) return null;
	if (pathname !== `${prefix}${COMPOSITOR_PATH}`) {
		throw new Error(`Unregistered video preview source module ${pathname.slice(prefix.length)}.`);
	}
	compositorBundle ??= bundleCompositor();
	return { body: await compositorBundle, contentType: 'text/javascript' };
}

async function bundleCompositor() {
	const { outputFiles } = await build({
		entryPoints: [fileURLToPath(new URL(`../../src/${COMPOSITOR_PATH}`, import.meta.url))],
		bundle: true,
		write: false,
		format: 'esm',
		target: 'es2022',
	});
	return outputFiles[0].text;
}
