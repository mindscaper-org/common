/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { parseTimelineInterchange } from '../src/common/editor/timeline-interchange-import.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';

const cut = 'TITLE: Interview\n* FPS: 25\n001 AX A2 C 00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00\n* FROM CLIP: dialogue.wav\n';

test('CMX A2/V retains picture and selects only the declared second audio channel', () => {
	const document = parseTimelineInterchange('Camera.edl', cut.replace(' A2 ', ' A2/V '));
	assert.deepEqual(document.tracks.map(({ kind }) => kind), ['video', 'audio']);
	assert.deepEqual(document.media.find(({ kind }) => kind === 'audio')?.channelIndices, [1]);
	assert.deepEqual(document.tracks[0]?.clips[0]?.start, document.tracks[1]?.clips[0]?.start);
});

test('CMX A2 stages only the second channel from a real stereo companion', async () => {
	const companion = new File([Uint8Array.from(encodeWav([new Float32Array(48_000).fill(.25), new Float32Array(48_000).fill(.5)],
		{ sampleRate: 48_000, float: true }))], 'dialogue.wav');
	let id = 0;
	let frames = 0;
	const { runtime } = createFixture({ createStableId: prefix => `${prefix}-${++id}` });
	runtime.store.beginSourceWrite = async () => ({ write: async channels => {
		assert.equal(channels.length, 1);
		assert.equal(channels[0]![0], .5);
		frames += channels[0]!.length;
	}, commit: async () => undefined, abort: async () => undefined });
	const result = await createNativeProjectService(runtime).openInterchange(new File([cut], 'Dialogue.edl'), { mediaFiles: [companion] });
	assert.ok(result);
	assert.equal(frames, 48_000);
	assert.deepEqual(result.companionFiles, [companion]);
});
