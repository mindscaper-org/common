/* SPDX-License-Identifier: AGPL-3.0-only */

/**
 * Routes for the retime preview harness page: a bare document, the repository
 * VFR fixture served with byte ranges, and the two retime modules transpiled
 * straight from source so a spec exercises the shipped code rather than a copy.
 */

import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { videoRetimePreviewMedia } from '../fixtures/video-retime-preview-media.js';

export const HARNESS_ROOT = '/__video-retime-preview__';
export const FIXTURE_PATH = `${HARNESS_ROOT}/video-retime-vfr-ordinal.mp4`;
const MODULE_NAMES = ['video-retime-preview-executor', 'video-retime-html-video-seek-port'];

export async function installHarnessRoutes(page, options = {}) {
	const strictModules = options.strictModules === true ? await transpileStrictModules() : new Map();
	await page.route(`**${HARNESS_ROOT}/**`, async (route) => {
		const pathname = new URL(route.request().url()).pathname;
		if (pathname === `${HARNESS_ROOT}/index.html`) {
			await route.fulfill({
				status: 200,
				contentType: 'text/html',
				body: '<!doctype html><meta charset="utf-8"><title>retime preview qualification</title>',
			});
			return;
		}
		if (pathname === FIXTURE_PATH) {
			const bytes = videoRetimePreviewMedia.file.buffer;
			const range = route.request().headers().range;
			const match = range?.match(/^bytes=(\d+)-(\d*)$/u);
			const start = match ? Number(match[1]) : 0;
			const requestedEnd = match?.[2] ? Number(match[2]) : bytes.byteLength - 1;
			const end = Math.min(requestedEnd, bytes.byteLength - 1);
			const body = bytes.subarray(start, end + 1);
			await route.fulfill({
				status: match ? 206 : 200,
				contentType: videoRetimePreviewMedia.file.mimeType,
				headers: {
					'Accept-Ranges': 'bytes',
					'Content-Length': String(body.byteLength),
					...(match ? { 'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}` } : {}),
				},
				body,
			});
			return;
		}
		const module = strictModules.get(pathname);
		if (module !== undefined) {
			await route.fulfill({ status: 200, contentType: 'text/javascript', body: module });
			return;
		}
		await route.fulfill({ status: 404, body: 'Unknown retime preview harness resource.' });
	});
}

async function transpileStrictModules() {
	const { outputFiles } = await build({
		entryPoints: MODULE_NAMES.map(name => fileURLToPath(new URL(`../../../src/common/editor/${name}.ts`, import.meta.url))),
		outdir: import.meta.dirname,
		write: false,
		bundle: true,
		splitting: true,
		format: 'esm',
		target: 'es2022',
		sourcemap: 'inline',
	});
	return new Map(outputFiles.map(file => [`${HARNESS_ROOT}/${basename(file.path)}`, file.text]));
}
