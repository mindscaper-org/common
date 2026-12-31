/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadVideoPreviewCompositorBundle, videoPreviewSourceResponse } from './browser/video-preview-source-route.js';

const ROUTE_ROOT = '/__video-preview-source-fixture__';
const SOURCE_ROOT = new URL(`${ROUTE_ROOT}/source/`, 'https://preview.invalid');
const COMPOSITOR = 'common/editor/ui/video-preview-compositor.js';

test('the M4 fixture serves a self-contained bundle of the production compositor', async () => {
	const response = await videoPreviewSourceResponse(`${SOURCE_ROOT.pathname}${COMPOSITOR}`, ROUTE_ROOT);
	assert.ok(response);
	assert.equal(response.contentType, 'text/javascript');
	const { metafile, outputFiles } = await loadVideoPreviewCompositorBundle();
	assert.equal(outputFiles.length, 1);
	assert.equal(response.body, outputFiles[0].text);
	const [output] = Object.values(metafile.outputs);
	assert.equal(output.entryPoint, `src/${COMPOSITOR}`);
	assert.deepEqual(output.imports, []);
	assert.ok(output.exports.includes('VideoPreviewCompositor'));
	for (const modulePath of [
		'common/editor/controller/clip-video/video-curves-gpu.ts',
		'common/editor/controller/clip-video/video-color-wheels-gpu.ts',
		'common/editor/controller/clip-video/video-global-develop-gpu.ts',
		'common/editor/controller/clip-video/internal/video-effect-lookup-gpu.ts',
		'common/editor/imaging/image-geometry-plan-v1.ts',
		'common/editor/ui/video-preview-effect-parameters.ts',
		'common/editor/ui/video-preview-noise-reduction-v1.ts',
	]) assert.ok(Object.hasOwn(output.inputs, `src/${modulePath}`), `expected production dependency ${modulePath}`);
});

test('the preview source fixture leaves unrelated routes to their caller', async () => {
	for (const pathname of [
		`${ROUTE_ROOT}/index.html`,
		`/other/source/${COMPOSITOR}`,
		`${ROUTE_ROOT}/source-other/${COMPOSITOR}`,
	]) assert.equal(await videoPreviewSourceResponse(pathname, ROUTE_ROOT), null);
});

test('the preview source fixture rejects unknown, neighboring and ambiguous module paths', async () => {
	for (const modulePath of [
		'common/editor/controller/clip-video/video-curves-gpu.ts',
		'common/editor/ui/video-preview-straight-rgba.ts',
		'common/editor/video-effects.js',
		'common/editor/missing.ts',
		'../../package.json',
		'common/editor/ui/../video-delivery-color.ts',
		'common/editor/%2e%2e/package.json',
		`${COMPOSITOR}?raw`,
		`${COMPOSITOR}#alias`,
	]) await assert.rejects(
		videoPreviewSourceResponse(`${SOURCE_ROOT.pathname}${modulePath}`, ROUTE_ROOT),
		{ message: `Unregistered video preview source module ${modulePath}.` },
	);
});
