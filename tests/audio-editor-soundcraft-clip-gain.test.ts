/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { assertPcmSamplesEqual } from './helpers/assert-pcm-samples.ts';
import { soundcraftSession } from './helpers/native-daw-import-fixtures.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const RATE = 48_000;

async function openSoundcraft(context: TestContext) {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const pcm = new Float32Array(RATE).fill(.001);
	const media = new File([Uint8Array.from(encodeWav([pcm], { sampleRate: RATE, float: true }))], 'voice.wav');
	return async (gain: number, gains?: readonly [number, number]) => {
		const session = soundcraftSession();
		const authored = session.tracks[0]!.playlists[1]!.clips[0]!;
		Object.assign(authored, {
			gain_db: 20 * Math.log10(gain),
			...(gains ? { gain_env: [[0, 20 * Math.log10(gains[0])], [authored.length, 20 * Math.log10(gains[1])]] } : {}),
		});
		const file = new File([JSON.stringify(session)], 'Voice.scraft');
		const opened = await controller.actions.project.openInterchange(file, { mediaFiles: [media] });
		const project = controller.project;
		assert.ok(opened && project);
		const [clip] = project.clips, [source] = project.sources;
		assert.ok(clip?.kind === 'audio' && source?.kind === 'audio');
		const audio = await store.loadSourceAudioBuffer(source.storageKey, await engine.getAudioContext({ resume: false }));
		assert.ok(audio instanceof AudioBuffer);
		assertPcmSamplesEqual(audio.getChannelData(0), pcm);
		const renderer = native.createEngine();
		try {
			const runtime = projectForRuntimeConsumers(project);
			const [resolvedClip] = runtime.clips;
			assert.ok(resolvedClip?.kind === 'audio');
			renderer.loadProject(runtime, new Map([[source.id, audio]]));
			const rendered = await renderer.renderMix({
				startFrame: resolvedClip.timelineStartFrame, endFrame: resolvedClip.timelineStartFrame + resolvedClip.durationFrames,
			});
			assert.ok(rendered instanceof AudioBuffer);
			return { clip, samples: rendered.getChannelData(0).slice(), report: opened.report };
		} finally {
			await renderer.dispose();
		}
	};
}

for (const gains of [undefined, [.5, 1.5] as const]) {
	test(`SoundCraft retains representable high clip gain ${gains ? 'with an authored envelope' : 'without an authored envelope'}`, async context => {
		const open = await openSoundcraft(context);
		const imported = await open(32, gains);
		const equivalent = await open(16, gains ? [gains[0] * 2, gains[1] * 2] : [2, 2]);
		assert.equal(imported.clip.gain, 16);
		assert.ok(imported.clip.envelope.length >= 2);
		assert.ok(!imported.report.items.some(item => item.code === 'soundcraft.gain-clamped'));
		if (!gains) assertPcmSamplesEqual(imported.samples, equivalent.samples);
		else for (let frame = 0; frame < equivalent.samples.length; frame++) {
			assert.ok(Math.abs(imported.samples[frame]! - equivalent.samples[frame]!) < 2e-6, `rendered sample ${frame}`);
		}
	});
}

test('SoundCraft still reports gain beyond the combined clip and envelope range', async context => {
	const open = await openSoundcraft(context);
	const imported = await open(512);
	assert.ok(imported.report.items.some(item => item.code === 'soundcraft.gain-clamped'));
	assert.ok(imported.samples.some(sample => sample > 0));
});
