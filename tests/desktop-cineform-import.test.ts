/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { admitCineFormImportProbe, cineFormImportArguments } from '../desktop/desktop-cineform-import.ts';
import { ReadCapabilityStore } from '../desktop/file-capabilities.js';
import { allocateTestTempDirectory } from './helpers/test-temp-directory.ts';

const sourceVideo = { codec_name: 'cfhd', codec_type: 'video', width: 1920, height: 1080, pix_fmt: 'yuv422p10le' };

test('CineForm import admits the actual selected video and maps optional first audio into a browser-playable copy', () => {
	const probe = { streams: [sourceVideo, { codec_name: 'pcm_s24le', codec_type: 'audio' }] };
	assert.deepEqual(admitCineFormImportProbe(JSON.stringify(probe)), { width: 1920, height: 1080, hasAudio: true });
	const args = cineFormImportArguments('/private/input.mov', '/private/output.mp4');
	for (const [input, expected] of [
		['-protocol_whitelist', 'file'],
		['-enable_drefs', '0'],
		['-i', '/private/input.mov'],
		['-fps_mode', 'passthrough'],
		['-c:v', 'libx264'],
		['-c:a', 'aac'],
	] as const) {
		assert.equal(args[args.indexOf(input) + 1], expected);
	}
	assert.ok(args.includes('0:a:0?'));
	assert.equal(args.at(-1), '/private/output.mp4');
});

test('CineForm import refuses renamed codecs, alpha, HDR, and unsupported geometry', () => {
	for (const wrong of [
		{ codec_name: 'h264' }, { pix_fmt: 'gbrap12le' }, { color_transfer: 'smpte2084' }, { width: 32768 },
	]) {
		assert.throws(() => admitCineFormImportProbe(JSON.stringify({ streams: [{ ...sourceVideo, ...wrong }] })), /CineForm/u);
	}
});

test('a converted desktop import is readable only for the lifetime of its temporary capability', async () => {
	const directory = await allocateTestTempDirectory('scape-cineform-test-');
	const path = join(directory, 'output.mp4');
	const reads = new ReadCapabilityStore();
	const owner = {};
	try {
		await writeFile(path, Uint8Array.of(1, 2, 3));
		const descriptor = await reads.registerOwnedSelectedRange({
			path, displayName: 'Imported movie.mp4', dispose: () => rm(path),
		}, { owner });
		assert.equal(descriptor.name, 'Imported movie.mp4');
		assert.equal(descriptor.mimeType, 'video/mp4');
		assert.equal((await reads.resolveHelperGrant(descriptor.id, { owner }))?.path, path);
		assert.equal(await reads.resolveHelperGrant(descriptor.id, { owner, originalOnly: true }), null);
		assert.equal(await reads.resolveOriginalFileGrant(descriptor.id, { owner }), null);
		assert.equal(await reads.release(descriptor.id, { owner }), true);
		await assert.rejects(() => stat(path), { code: 'ENOENT' });
	} finally {
		await reads.dispose();
		await rm(directory, { recursive: true, force: true });
	}
});
