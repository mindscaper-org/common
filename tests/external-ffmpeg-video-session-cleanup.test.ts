/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import { access, rm, type FileHandle } from 'node:fs/promises';
import test from 'node:test';

import { cleanupExternalFfmpegVideoSessionFiles } from '../desktop/external-ffmpeg-video-session-cleanup.ts';
import { allocateTestTempDirectory } from './helpers/test-temp-directory.ts';

test('video session cleanup still removes scratch when retained output close fails', async () => {
	const scratchDirectory = await allocateTestTempDirectory('soundscaper-video-cleanup-');
	const closeFailure = new Error('close failed');
	const target = {
		output: { close: async () => { throw closeFailure; } } as unknown as FileHandle,
		scratchDirectory,
	};
	try {
		await assert.rejects(cleanupExternalFfmpegVideoSessionFiles(target), (error: unknown) => {
			assert.ok(error instanceof AggregateError);
			assert.strictEqual(error.errors[0], closeFailure);
			return true;
		});
		await assert.rejects(access(scratchDirectory), /ENOENT/u);
	} finally {
		await rm(scratchDirectory, { recursive: true, force: true });
	}
});
