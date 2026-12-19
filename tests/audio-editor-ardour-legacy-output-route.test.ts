/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { audioBufferChannels } from '../src/common/editor/rendered-audio-channels.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { ardourSession } from './helpers/native-daw-import-fixtures.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

test('Ardour File Open routes through a legacy auxiliary strip whose ID is stored on IO', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const sampleRate = 48_000;
	const audio = new File([Uint8Array.from(encodeWav([new Float32Array(sampleRate).fill(1 / 256)], { sampleRate, float: true }))], 'voice.wav');
	const session = ardourSession().replace('name="solo" value="1"', 'name="solo" value="0"')
		.replace('</Pannable>', `</Pannable><IO direction="Output"><Port name="Dialogue/audio_out 1">
			<Connection other="Return/audio_in 1"/></Port></IO>`)
		.replace('</Routes>', `<Route id="99" name="Return" default-type="audio">
			<IO direction="Input" id="88"><Port name="Return/audio_in 1"/></IO>
			<Processor type="amp"><Controllable name="gaincontrol" value=".25"/></Processor>
		</Route></Routes>`);
	const openAndRender = async (xml: string) => {
		const opened = await controller.actions.project.openInterchange(new File([xml], 'Return.ardour'), { mediaFiles: [audio] });
		assert.ok(opened);
		const project = clipboardProject(controller.project);
		const auxiliary = project.mixer.groups.find(strip => strip.name === 'Return');
		assert.ok(auxiliary);
		const trackId = project.tracks[0]?.id;
		const assignment = project.mixer.edges.find(edge => edge.kind === 'assignment' && edge.source.kind === 'track' && edge.source.id === trackId);
		assert.deepEqual(assignment?.destination, { kind: 'mixer-node', id: auxiliary.id });
		assert.ok(!opened.report.items.some(item => item.code === 'ardour.routing-target-missing'));
		return audioBufferChannels(await engine.renderMix({ startFrame: 28_000, endFrame: 32_000, includeTail: false })).map(channel => channel.slice());
	};
	const expected = await openAndRender(session);
	assert.ok(expected[0]?.some(sample => sample !== 0));
	const legacy = session.replace('<Route id="99" name="Return"', '<Route name="Return"');
	assertPcmChannelsEqual(await openAndRender(legacy), expected);
});
