/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAudioEditorFileService } from '../src/common/editor/file-service.js';
import { deferred } from './helpers/async-test-control.ts';

test('cancelling a buffered save retires the native destination returned by its chooser', async () => {
	const controller = new AbortController();
	const choice = deferred<{ id: string; name: string }>();
	const released: string[] = [];
	let writeStarts = 0;
	const fileService = createAudioEditorFileService({
		bridge: {
			chooseSaveTarget: () => choice.promise,
			async releaseSaveTarget(id: string) { released.push(id); },
			async beginWrite() { writeStarts++; return { writeId: 'sidecar-write', chunkSize: 64 }; },
		},
	});

	const saving = fileService.saveFile({
		purpose: 'labels', suggestedName: 'captions.vtt', text: 'WEBVTT\n', signal: controller.signal,
	});
	controller.abort();
	choice.resolve({ id: 'caption-target', name: 'captions.vtt' });
	await assert.rejects(saving, { name: 'AbortError' });
	assert.equal(writeStarts, 0);
	assert.deepEqual(released, ['caption-target']);
});
