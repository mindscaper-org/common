/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeMediaHostInvocation } from '../desktop/native-media-helper-job.ts';
import { prepareNativeVideoOutputVerification } from '../desktop/native-media-video-output-verification.ts';

test('verified outputs use one file body on a link-capable filesystem', { skip: process.platform !== 'linux' }, async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'framescaper-verified-video-'));
	context.after(() => rm(root, { force: true, recursive: true }));
	const output = join(root, 'export.webm');
	const invocation = await webmInvocation(root, output);
	const prepared = await prepareNativeVideoOutputVerification(invocation);
	try {
		const privatePath = prepared.invocation.temporaryOutputPath!;
		assert.notEqual(privatePath, output);
		await writeFile(privatePath, 'encoded frames');
		const original = await lstat(privatePath);
		await prepared.publish();
		const published = await lstat(output);
		assert.equal(published.dev, original.dev);
		assert.equal(published.ino, original.ino);
		await assert.rejects(prepared.publish(), { code: 'EEXIST' });
	} finally { await prepared.close(); }
	assert.equal(await readFile(output, 'utf8'), 'encoded frames');
});

async function webmInvocation(root: string, output: string): Promise<NativeMediaHostInvocation> {
	const path = join(root, 'plan.json');
	const plan = JSON.stringify({ deliveryProfile: 'encode-webm-vp9' });
	await writeFile(path, plan);
	return {
		operation: 'media-render', executablePath: join(root, 'unused-host'),
		plan: { path, sha256: createHash('sha256').update(plan).digest('hex') },
		sources: [], videoTimingAssets: [], backend: 'native-cpu', maximumOutputBytes: 1024,
		scratchPath: root, decodeOutputPath: null, destinationRoot: root, temporaryOutputPath: output,
		proxyRecipe: null, imageSequence: null,
	};
}
