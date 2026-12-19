/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPcmSamplesEqual } from './helpers/assert-pcm-samples.ts';
import { lowClockPcmFixture } from './helpers/low-clock-pcm-fixture.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

test('Source Editor auditions a native 1 kHz selection at the actual playback clock and applies at 1 kHz', async context => {
	const render = createNodeWebAudioEngineFactory(context);
	const engine = render.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: render.createEngine });
	try {
		const { file, channel } = lowClockPcmFixture(1000);
		await controller.actions.project.importFiles([file]);
		const [original] = controller.project?.sources ?? [];
		const [clip] = controller.project?.clips ?? [];
		assert.ok(original?.kind === 'audio' && clip?.kind === 'audio');
		assert.equal(original.sampleRate, 1000);
		const startFrame = 253, endFrame = 753;
		controller.actions.effects.setSourceSelection({ clipId: clip.id, startFrame, endFrame });
		const playback = await engine.getAudioContext({ resume: true });
		assert.throws(() => playback.createBuffer(1, 1, original.sampleRate), { name: 'NotSupportedError' });
		const played: AudioBufferSourceNode[] = [];
		const createBufferSource = playback.createBufferSource.bind(playback);
		context.mock.method(playback, 'createBufferSource', () => {
			const node = createBufferSource();
			played.push(node);
			return node;
		});

		assert.equal(await controller.actions.effects.previewSelection({ type: 'audacity-amplify', params: { gainDb: 0 } }), true);
		const dry = played.at(-1)?.buffer;
		assert.ok(dry);
		assert.equal(dry.sampleRate, playback.sampleRate);
		assert.equal(dry.duration, .5);
		assert.equal(dry.numberOfChannels, 1);
		const dryPcm = dry.getChannelData(0);
		for (let sourceOffset = 25; sourceOffset < 475; sourceOffset += 7) {
			const renderedFrame = Math.round(sourceOffset * dry.sampleRate / original.sampleRate);
			assert.ok(Math.abs(dryPcm[renderedFrame]! - channel[startFrame + sourceOffset]!) < .003);
		}
		const inner = dryPcm.subarray(Math.round(.025 * dry.sampleRate), Math.round(.475 * dry.sampleRate));
		let positiveCrossings = 0;
		for (let frame = 1; frame < inner.length; frame++) {
			if (inner[frame - 1]! <= 0 && inner[frame]! > 0) positiveCrossings++;
		}
		assert.equal(positiveCrossings, 36, 'half-second audition retains the authored 80 Hz pitch');

		assert.equal(await controller.actions.effects.previewSelection({ type: 'audacity-invert', params: {} }), true);
		assert.equal(played.length, 2);
		const wet = played.at(-1)?.buffer;
		assert.ok(wet);
		assert.equal(wet.sampleRate, dry.sampleRate);
		assert.equal(wet.length, dry.length);
		assertPcmSamplesEqual(wet.getChannelData(0), dryPcm.map(sample => -sample));
		assert.equal(controller.project?.clips[0]?.sourceId, original.id);
		assertPcmSamplesEqual((await store.readSourceChunk(original.storageKey, 0))!.channels[0], channel);

		const failure = new Error('Audio allocation failed for a different reason.');
		const rejectPreviewBuffer = context.mock.method(playback, 'createBuffer', () => { throw failure; });
		await assert.rejects(controller.actions.effects.previewSelection({ type: 'audacity-invert', params: {} }), error => error === failure);
		assert.equal(played.length, 2);
		rejectPreviewBuffer.mock.restore();

		await controller.actions.effects.applySelection({ type: 'audacity-invert', params: {} });
		const result = controller.project?.sources.find(source => source.id === controller.project?.clips[0]?.sourceId);
		assert.ok(result?.kind === 'audio');
		assert.notEqual(result.id, original.id);
		assert.equal(result.sampleRate, 1000);
		assert.equal(result.frameCount, 1000);
		const chunk = await store.readSourceChunk(result.storageKey, 0);
		assert.ok(chunk);
		assertPcmSamplesEqual(chunk.channels[0], channel.map((sample, frame) => frame >= startFrame && frame < endFrame ? -sample : sample));
	} finally { await controller.dispose(); await render.dispose(); }
});
