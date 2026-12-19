/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { audioBufferChannels } from '../src/common/editor/rendered-audio-channels.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { FANOUT_BUSES, FANOUT_CASES, FANOUT_FALLBACK_CASES, FANOUT_SOURCE_PCM, ardourOutputFanoutSession } from './helpers/ardour-output-fanout-fixture.ts';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const warning = 'ardour.output-fanout-converted';

test('Ardour File Open keeps exact parallel output assignments and their saved mute and solo state', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const sampleRate = 48_000;
	const audio = new File([Uint8Array.from(encodeWav(FANOUT_SOURCE_PCM.map(sample => new Float32Array(sampleRate).fill(sample)),
		{ sampleRate, float: true }))], 'voice.wav');
	for (const settings of [...FANOUT_CASES, ...FANOUT_FALLBACK_CASES]) {
		const xml = ardourOutputFanoutSession(settings);
		const opened = await controller.actions.project.openInterchange(new File([xml], 'Fanout.ardour'), { mediaFiles: [audio] });
		assert.ok(opened);
		const project = clipboardProject(controller.project);
		const trackId = project.tracks[0]?.id;
		const mainGate = project.mixer.groups.find(strip => strip.name === 'Dialogue (main output)');
		const assignments = project.mixer.edges.filter(edge => edge.kind === 'assignment' && edge.source.kind !== 'master' && edge.source.id === (mainGate?.id ?? trackId));
		const fallback = Boolean(settings.ambiguous || settings.external || settings.narrowReturn);
		if (fallback) assert.deepEqual(assignments.map(edge => edge.destination), [{ kind: 'master' }], settings.name);
		else {
			const targetMaps = assignments.map(({ destination, channelMap, level, position }) => ({
				name: destination.kind === 'mixer-node' ? project.mixer.groups.find(strip => strip.id === destination.id)?.name : destination.kind,
				channelMap, level, position,
			})).sort((left, right) => (left.name ?? '').localeCompare(right.name ?? ''));
			assert.deepEqual(targetMaps, FANOUT_BUSES.map(({ name, map }) => ({ name, channelMap: map, level: 1, position: 'post-fader' })), settings.name);
		}
		assert.equal(opened.report.items.some(item => item.code === warning), fallback, settings.name);
		const frames = 4000;
		const rendered = await engine.renderMix({ startFrame: 28_000, endFrame: 28_000 + frames, includeTail: false });
		assertPcmChannelsEqual(audioBufferChannels(rendered), settings.pcm.map(sample => new Float32Array(frames).fill(sample)), settings.name);
	}
});
