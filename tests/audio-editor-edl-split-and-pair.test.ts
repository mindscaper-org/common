/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeProjectService } from '../src/common/editor/controller/document/native-project-service.ts';
import { parseTimelineInterchange } from '../src/common/editor/timeline-interchange-import.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createFixture } from './helpers/native-project-service-fixture.ts';

test('CMX SPLIT shares the source locator and title while keeping separate picture and audio addresses', () => {
	const text = `TITLE: Interview
* FPS: 25
SPLIT: AUDIO DELAY= 00:00:00:06
001 AX V C 00:00:02:00 00:00:03:00 01:00:00:00 01:00:01:00
001 AX A C 00:00:05:00 00:00:06:00 01:00:00:06 01:00:01:06
* FROM CLIP NAME: Editorial take
* FROM CLIP: file:///camera/Interview.mov
`;
	const document = parseTimelineInterchange('Split.edl', text);
	assert.deepEqual(document.media.map(({ path }) => path), ['file:///camera/Interview.mov', 'file:///camera/Interview.mov']);
	assert.deepEqual(document.tracks.flatMap(({ clips }) => clips.map(({ name, start, sourceStart }) => [name, start, sourceStart])), [
		['Editorial take', { num: 0, den: 1 }, { num: 2, den: 1 }],
		['Editorial take', { num: 6, den: 25 }, { num: 5, den: 1 }],
	]);
});

test('CMX AA stages the declared stereo pair from a four-channel companion', async () => {
	const text = 'TITLE: Interview\n* FPS: 25\n001 AX AA C 00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00\n* FROM CLIP: camera.wav\n';
	const bytes = Uint8Array.from(encodeWav([.125, .25, .5, .75].map(level => new Float32Array(48_000).fill(level)), { sampleRate: 48_000, float: true }));
	const audio = new File([bytes], 'camera.wav');
	let id = 0;
	let frames = 0;
	const { runtime } = createFixture({ createStableId: prefix => `${prefix}-${++id}` });
	runtime.store.beginSourceWrite = async () => ({ write: async channels => {
		assert.deepEqual(channels.map(channel => channel[0]), [.125, .25]);
		frames += channels[0]!.length;
	}, commit: async () => undefined, abort: async () => undefined });
	const result = await createNativeProjectService(runtime).openInterchange(new File([text], 'Dialogue.edl'), { mediaFiles: [audio] });
	assert.ok(result);
	assert.equal(frames, 48_000);
	const av = parseTimelineInterchange('Camera.edl', text.replace(' AA ', ' AA/V '));
	assert.deepEqual(av.tracks.map(({ kind }) => kind), ['video', 'audio']);
	assert.deepEqual(av.media.find(({ kind }) => kind === 'audio')?.channelIndices, [0, 1]);
});
