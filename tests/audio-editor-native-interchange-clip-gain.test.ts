/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { projectForRuntimeConsumers } from '../src/common/editor/project-current-runtime.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { validateSoundscaperProject } from '../src/soundscaper/editor-project-validation.ts';
import { ardourSession } from './helpers/native-daw-import-fixtures.ts';
import { hindenburgSession } from './helpers/hindenburg-import-fixture.ts';
import { reaperSession } from './helpers/reaper-import-fixture.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { createFixtureSamples } from './helpers/generated-fixture-arrays.ts';

const sampleRate = 48_000;
const pcm = createFixtureSamples(sampleRate, (frame) => ((frame % 53) - 25) / 2 ** 16);
const fixtures = [
	{ format: 'reaper', extension: 'rpp', text: (gain: number) => reaperSession()
		.replace('VOLPAN 0.5 0 0.5 -1', `VOLPAN 8 0 ${-gain / 8} -1`) },
	{ format: 'ardour', extension: 'ardour', text: (gain: number) => ardourSession()
		.replace('scale-amplitude="0.75"', `scale-amplitude="${gain}"`)
		.replace('muted="0"/>', 'muted="0"><Envelope><AutomationList interpolation-style="Linear"><events>0 0.25\n24000 0.75</events></AutomationList></Envelope></Region>') },
	{ format: 'hindenburg', extension: 'nhsx', text: (gain: number) => hindenburgSession()
		.replace('ClipGain="-6.020599913279624"', `ClipGain="${20 * Math.log10(gain)}"`) },
];

for (const { format, extension, text } of fixtures) test(`${format} File Open retains bounded high clip gain and its authored controls`, async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const open = async (gain: number, material = pcm) => {
		const file = new File([text(gain)], `Gain.${extension}`);
		const audio = new File([Uint8Array.from(encodeWav([material], { sampleRate, float: true }))], 'voice.wav');
		const result = await controller.actions.project.openInterchange(file, { mediaFiles: [audio] });
		const project: unknown = controller.project;
		assert.ok(result && validateSoundscaperProject(project));
		const [clip] = projectForRuntimeConsumers(project).clips;
		const [source] = project.sources;
		assert.ok(clip?.kind === 'audio' && source?.kind === 'audio');
		const buffer = await store.loadSourceAudioBuffer(source.storageKey, await engine.getAudioContext({ resume: false }));
		assert.ok(buffer instanceof AudioBuffer);
		assert.deepEqual(buffer.getChannelData(0), material);
		const audioBuffer = await engine.renderMix({ startFrame: clip.timelineStartFrame, endFrame: clip.timelineStartFrame + clip.durationFrames });
		assert.ok(audioBuffer instanceof AudioBuffer);
		return { clip, audioBuffer, warnings: result.report.items.filter(item => item.code === `${format}.gain-clamped`) };
	};

	for (const gain of [32, 256]) {
		const factor = gain / 16;
		const imported = await open(gain);
		const reference = await open(16, pcm.map(sample => sample * factor));
		const authoredEnvelope = reference.clip.envelope.length ? reference.clip.envelope : [{ frame: 0, value: 1 }, { frame: reference.clip.durationFrames, value: 1 }];
		assert.equal(imported.clip.gain, 16);
		assert.deepEqual(imported.warnings, [], String(gain));
		assert.deepEqual(reference.warnings, []);
		assert.deepEqual(imported.clip.envelope.map(point => point.frame), authoredEnvelope.map(point => point.frame));
		for (const [index, point] of imported.clip.envelope.entries()) {
			assert.ok(Math.abs(point.value - factor * authoredEnvelope[index]!.value) < 1e-12);
		}
		assert.equal(Boolean(imported.clip.inverted), format === 'reaper');
		assert.deepEqual([
			imported.clip.timelineStartFrame, imported.clip.sourceStartFrame, imported.clip.durationFrames,
			imported.clip.sourceDurationFrames, imported.clip.fadeInFrames, imported.clip.fadeOutFrames,
		], [24_000, 12_000, 24_000, 24_000, ...(format === 'ardour' ? [0, 0] : [480, 960])]);
		assert.equal(imported.audioBuffer.numberOfChannels, reference.audioBuffer.numberOfChannels);
		for (let channel = 0; channel < imported.audioBuffer.numberOfChannels; channel++) {
			const expected = reference.audioBuffer.getChannelData(channel);
			assert.ok(expected.some(sample => Math.abs(sample) > .0001));
			assert.deepEqual(imported.audioBuffer.getChannelData(channel), expected);
		}
	}

	const beyond = await open(512);
	assert.equal(beyond.clip.gain, 16);
	assert.deepEqual(beyond.clip.envelope, format === 'ardour' ? [{ frame: 0, value: .25 }, { frame: 24_000, value: .75 }] : []);
	assert.equal(beyond.warnings.length, 1);
	assert.equal(beyond.warnings[0]?.data.importedGain, 16);
});
