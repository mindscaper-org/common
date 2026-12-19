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

const sourceNames = ['Dialogue/audio_out 1', 'Dialogue/audio_out 2'];
const targetNames = ['Return/audio_in 1', 'Return/audio_in 2'];

function session(outputs: readonly (readonly string[])[], inputs: readonly (readonly string[])[]) {
	const ports = (names: readonly string[], connections: readonly (readonly string[])[]) => names.map((name, index) =>
		`<Port name="${name}" type="audio">${connections[index]?.map(other => `<Connection other="${other}"/>`).join('') ?? ''}</Port>`).join('');
	return ardourSession(true).replace('name="solo" value="1"', 'name="solo" value="0"')
		.replace('name="pan-azimuth" value="0.25"', 'name="pan-azimuth" value="0.5"')
		.replace('</Sources>', '<Source id="11" name="voice.wav" type="audio" channel="1"/></Sources>')
		.replace('source-0="10" channels="1"', 'source-0="10" source-1="11" channels="2"')
		.replace('</Pannable>', `</Pannable><IO direction="Output">${ports(sourceNames, outputs)}</IO>`)
		.replace('</Routes>', `<Route id="99" name="Return" default-type="audio"><IO direction="Input">${ports(targetNames, inputs)}</IO></Route></Routes>`);
}

test('Ardour File Open restores explicitly named stereo port maps on a single auxiliary assignment', async context => {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller } = await controllerSession(context, { engine, engineFactory: native.createEngine });
	const sampleRate = 48_000;
	const audio = new File([Uint8Array.from(encodeWav([new Float32Array(sampleRate).fill(.125), new Float32Array(sampleRate).fill(.375)],
		{ sampleRate, float: true }))], 'voice.wav');
	const openAndRender = async (xml: string, expectedMap: readonly number[]) => {
		const opened = await controller.actions.project.openInterchange(new File([xml], 'Patchbay.ardour'), { mediaFiles: [audio] });
		assert.ok(opened);
		const project = clipboardProject(controller.project);
		const trackId = project.tracks[0]?.id;
		const auxiliary = project.mixer.groups.find(strip => strip.name === 'Return');
		assert.ok(auxiliary);
		const edge = project.mixer.edges.find(edge => edge.kind === 'assignment' && edge.source.kind === 'track' && edge.source.id === trackId);
		assert.deepEqual(edge?.destination, { kind: 'mixer-node', id: auxiliary.id });
		assert.deepEqual(edge?.channelMap, expectedMap);
		return audioBufferChannels(await engine.renderMix({ startFrame: 28_000, endFrame: 32_000, includeTail: false })).map(channel => channel.slice());
	};
	const expected = await openAndRender(session([[targetNames[0]!], [targetNames[1]!]], [[sourceNames[0]!], [sourceNames[1]!]]), [0, 1]);
	assert.ok(expected[1]![1000]! > expected[0]![1000]!);
	const crossed = [expected[1]!, expected[0]!];
	const crossedSession = session([[targetNames[1]!], [targetNames[0]!]], [[sourceNames[1]!], [sourceNames[0]!]]);
	assertPcmChannelsEqual(await openAndRender(crossedSession, [1, 0]), crossed);
	assertPcmChannelsEqual(await openAndRender(session([[targetNames[1]!], []], [[sourceNames[1]!], []]), [1, 0]), crossed);
	assertPcmChannelsEqual(await openAndRender(session([[], []], [[sourceNames[1]!], [sourceNames[0]!]]), [1, 0]), crossed);
	const leftOnly = session([[targetNames[0]!], []], [[sourceNames[0]!], []]);
	assertPcmChannelsEqual(await openAndRender(leftOnly, [0, -1]),
		[expected[0]!, new Float32Array(expected[0]!.length)]);
	assertPcmChannelsEqual(await openAndRender(leftOnly.replace(`<Port name="${targetNames[1]}" type="audio"></Port>`, ''), [0, 1]), expected);
	const additionalInputClaim = `<Route id="100" name="Other" default-type="audio"><IO direction="Input">
		<Port name="Other/audio_in 1" type="audio"><Connection other="${sourceNames[0]}"/></Port></IO></Route>`;
	assertPcmChannelsEqual(await openAndRender(crossedSession.replace('</Routes>', `${additionalInputClaim}</Routes>`), [0, 1]), expected);
	assertPcmChannelsEqual(await openAndRender(session([[targetNames[0]!], [targetNames[0]!]], [[sourceNames[0]!, sourceNames[1]!], []]), [0, 1]), expected);
	assertPcmChannelsEqual(await openAndRender(session([[targetNames[0]!], ['Return/unrecognized']], [[sourceNames[0]!], []]), [0, 1]), expected);
	const twoAux = session([[targetNames[0]!], [targetNames[1]!]], [[sourceNames[0]!], [sourceNames[1]!]])
		.replace('</IO></Route></Routes>', `</IO><IO direction="Output">
			<Port name="Return/audio_out 1" type="audio"/><Port name="Return/audio_out 2" type="audio"/>
		</IO></Route><Route id="100" name="Other" default-type="audio"><IO direction="Input">
			<Port name="Other/audio_in 1" type="audio"><Connection other="Return/audio_out 1"/></Port>
			<Port name="Other/audio_in 2" type="audio"><Connection other="Return/audio_out 2"/></Port>
		</IO></Route></Routes>`);
	assertPcmChannelsEqual(await openAndRender(twoAux, [0, 1]), expected);
	const cycle = twoAux.replace('</IO></Route></Routes>', `</IO><IO direction="Output">
		<Port name="Other/audio_out 1" type="audio"><Connection other="Return/audio_in 1"/></Port>
		<Port name="Other/audio_out 2" type="audio"><Connection other="Return/audio_in 2"/></Port>
	</IO></Route></Routes>`);
	assertPcmChannelsEqual(await openAndRender(cycle, [0, 1]), expected.map(channel => new Float32Array(channel.length)));
});
