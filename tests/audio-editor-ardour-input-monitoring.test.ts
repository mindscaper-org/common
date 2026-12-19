/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { audioBufferChannels } from '../src/common/editor/rendered-audio-channels.ts';
import { encodeWav } from '../src/common/editor/wav.js';
import { createSoundscaperScapeNativeRuntime } from '../src/soundscaper/editor-scape-native.ts';
import { assertPcmChannelsEqual } from './helpers/assert-pcm-samples.ts';
import { clipboardProject } from './helpers/clipboard-source-custody.ts';
import { ardourSession } from './helpers/native-daw-import-fixtures.ts';
import { createNodeWebAudioEngineFactory } from './helpers/node-web-audio-engine.ts';
import { controllerSession } from './helpers/soundscaper-controller-session.ts';

const monitorInput = '<Controllable name="monitor" monitoring="MonitorInput" value="1"/>';
const sampleRate = 48_000;
const sampleCount = 4_000;
const audioPort = (name: string, wire = '') => `<Port name="${name}" type="audio">${wire}</Port>`;
const connect = (port: string) => `<Connection other="${port}"/>`;
const io = (direction: 'Input' | 'Output', ports: (channel: number) => string) => `<IO direction="${direction}">${[1, 2].map(ports).join('')}</IO>`;
const amp = (gain: number, automate = false) => `<Processor type="amp"><Controllable name="gaincontrol" value="${gain}"/>${automate ? '<Automation><AutomationList automation-id="gain" state="Play" interpolation-style="Discrete"><events>0 .25\n30000 .5</events></AutomationList></Automation>' : ''}</Processor>`;

function fixture(options: Readonly<{ monitoring?: string; bus?: boolean; reciprocal?: boolean; automate?: boolean; pan?: number; solo?: boolean; mute?: boolean; send?: boolean }> = {}) {
	const dialogueOut = io('Output', channel => audioPort(`Dialogue/audio_out ${channel}`, options.reciprocal ? '' : connect(`Return/audio_in ${3 - channel}`)));
	const receiverIn = io('Input', channel => audioPort(`Return/audio_in ${channel}`, options.reciprocal ? connect(`Dialogue/audio_out ${3 - channel}`) : ''));
	const receiverOut = io('Output', channel => audioPort(`Return/audio_out ${channel}`, connect(`Programme/audio_in ${channel}`)));
	const send = options.send ? '<Processor type="intsend" active="1" send-to="102"><Amplifier><Controllable name="gaincontrol" value="0.5"/></Amplifier></Processor>' : '';
	const receiver = `<Route id="99" name="Return" default-type="audio"${options.bus ? '' : ' audio-playlist="39"'}>
		${options.bus ? '' : options.monitoring ?? monitorInput}${receiverIn}${receiverOut}${amp(.25, options.automate)}${send}
		<Pannable><Controllable name="pan-azimuth" value="${options.pan ?? .5}"/></Pannable>
		<Controllable name="mute" value="${options.mute ? 1 : 0}"/><Controllable name="solo" value="${options.solo ? 1 : 0}"/>
	</Route>`;
	const programme = `<Route id="101" name="Programme" default-type="audio">${io('Input', channel => audioPort(`Programme/audio_in ${channel}`))}${amp(.5)}</Route>`;
	const cue = options.send ? `<Route id="102" name="Cue" default-type="audio">${io('Input', channel => audioPort(`Cue/audio_in ${channel}`))}${amp(.25)}</Route>` : '';
	const session = ardourSession(true).replace('name="solo" value="1"', 'name="solo" value="0"')
		.replace('name="pan-azimuth" value="0.25"', 'name="pan-azimuth" value="0.5"')
		.replace('</Sources>', '<Source id="11" name="voice.wav" type="audio" channel="1"/></Sources>')
		.replace('source-0="10" channels="1"', 'source-0="10" source-1="11" channels="2"')
		.replace('</Pannable>', `</Pannable>${dialogueOut}`)
		.replace('</Routes>', `${receiver}${programme}${cue}</Routes>`);
	return options.bus ? session : session.replace('</Playlists>', '<Playlist id="39" name="Return" type="audio" orig-track-id="99"/></Playlists>');
}

async function openSession(context: TestContext) {
	const native = createNodeWebAudioEngineFactory(context);
	const engine = native.createEngine();
	const { controller, store } = await controllerSession(context, { engine, engineFactory: native.createEngine, scapeProjectRuntime: createSoundscaperScapeNativeRuntime() });
	const media = new File([Uint8Array.from(encodeWav([new Float32Array(sampleRate).fill(.125), new Float32Array(sampleRate).fill(.375)], { sampleRate, float: true }))], 'voice.wav');
	async function render(startFrame = 28_000) {
		return audioBufferChannels(await engine.renderMix({ startFrame, endFrame: startFrame + sampleCount, includeTail: false })).map(channel => channel.slice());
	}
	async function open(xml: string) {
		const result = await controller.actions.project.openInterchange(new File([xml], 'Receiver.ardour'), { mediaFiles: [media] });
		assert.ok(result);
		return { project: clipboardProject(controller.project), items: result.report.items, pcm: await render() };
	}
	return { controller, store, open, render };
}

const expectedPcm = (gain: number) => [.375, .125].map(input => new Float32Array(sampleCount).fill(input * .75 * .5 * gain * .5));

for (const reciprocal of [false, true]) test(`Ardour restores exact ${reciprocal ? 'input' : 'output'}-side wiring to an empty input-monitored audio track`, async context => {
	const { controller, store, open, render } = await openSession(context);
	const imported = await open(fixture({ reciprocal }));
	const editTrack = imported.project.tracks.find(track => track.name === 'Return (edit lane)');
	const receiver = imported.project.mixer.groups.find(group => group.name === 'Return');
	const programme = imported.project.mixer.groups.find(group => group.name === 'Programme');
	assert.ok(editTrack?.type === 'audio' && receiver && programme);
	assert.equal(editTrack.gain, 1);
	assert.equal(receiver.gain, .25);
	assert.match(JSON.stringify(editTrack.opaqueExtensions), /MonitorInput/u);
	assert.deepEqual(editTrack.clipIds, []);
	assert.ok(!imported.items.some(item => item.code === 'ardour.routing-target-missing'));
	assert.ok(imported.items.some(item => item.code === 'ardour.input-monitoring-converted' && item.data.routeId === '99'));
	const input = imported.project.mixer.edges.find(edge => edge.kind === 'assignment' && edge.source.kind === 'track' && edge.source.id === imported.project.tracks[0]?.id);
	assert.deepEqual(input?.destination, { kind: 'mixer-node', id: receiver.id });
	assert.deepEqual(input?.channelMap, [1, 0]);
	assert.deepEqual(imported.project.mixer.edges.find(edge => edge.kind === 'assignment' && edge.source.kind === 'mixer-node' && edge.source.id === receiver.id)?.destination, { kind: 'mixer-node', id: programme.id });
	assertPcmChannelsEqual(imported.pcm, expectedPcm(.25));
	if (reciprocal) return;
	controller.actions.timeline.setSelection(52_000, 52_000, { trackIds: [editTrack.id] });
	const clipId = await controller.actions.generators.generate('tone', { trackId: editTrack.id, channelCount: 1, durationSeconds: .125, frequency: 480, amplitude: .5, atFrame: 52_000 });
	assert.ok(clipId);
	const edited = clipboardProject(controller.project);
	assert.deepEqual(edited.tracks.find(track => track.id === editTrack.id)?.clipIds, [clipId]);
	const clip = edited.clips.find(candidate => candidate.id === clipId);
	assert.ok(clip);
	const startFrame = Number(clip.timelineStartFrame);
	const archive = await createSoundscaperScapeNativeRuntime().exportScapeProject(edited, store);
	assert.ok(archive.blob);
	await controller.actions.project.openScapeFile(new File([archive.blob], 'Receiver.sscape'), () => 'copy');
	const beforeGainChange = await render(startFrame);
	assert.ok(beforeGainChange.every(channel => channel.some(sample => Math.abs(sample) > .01)),
		`new clip starts at ${startFrame}, peak levels ${beforeGainChange.map(channel => Math.max(...channel.map(Math.abs)))}`);
	assert.ok(controller.actions.mixer.updateBus('group', receiver.id, { gain: .5 }));
	assertPcmChannelsEqual(await render(startFrame), beforeGainChange.map(channel => channel.map(sample => sample * 2)));
	assertPcmChannelsEqual(await render(), expectedPcm(.5));
});

test('Ardour input monitor group keeps the fader automation, mute, solo, and downstream send', async context => {
	const { open } = await openSession(context);
	const options = { automate: true, pan: .625, solo: true, send: true };
	const control = await open(fixture({ ...options, bus: true }));
	const imported = await open(fixture(options));
	const receiver = imported.project.mixer.groups.find(candidate => candidate.name === 'Return');
	const cue = imported.project.mixer.groups.find(candidate => candidate.name === 'Cue');
	assert.ok(receiver?.solo && cue);
	assert.equal(receiver.pan, .25);
	const send = imported.project.mixer.edges.find(edge => edge.kind === 'send' && edge.source.kind === 'mixer-node' && edge.source.id === receiver.id);
	assert.deepEqual(send?.destination, { kind: 'mixer-node', id: cue.id });
	assert.equal(send?.position, 'post-fader');
	assert.deepEqual(imported.project.automationLanes.map(lane => lane.address), [{ kind: 'strip', strip: { kind: 'mixer-node', id: receiver.id }, parameterId: 'gain' }]);
	assertPcmChannelsEqual(imported.pcm, control.pcm);
	assert.ok(imported.pcm[0]![1000]! > 0);
	assert.equal(imported.pcm[0]![3000]!, imported.pcm[0]![1000]! * 2);
	assertPcmChannelsEqual((await open(fixture({ mute: true, send: true }))).pcm, expectedPcm(0));
});

test('Ardour keeps a track with non-input-only or uncertain monitoring in its existing routing fallback', async context => {
	const { open } = await openSession(context);
	const animatedMonitor = monitorInput.replace('/>', '><AutomationList automation-id="monitor" state="Play"><events>0 1\n30000 2</events></AutomationList></Controllable>');
	const slavedMonitor = monitorInput.replace('/>', '><masters><master id="18"/></masters></Controllable>');
	for (const xml of [fixture({ monitoring: '' }), fixture({ monitoring: '<Controllable name="monitor" value="1"/>' }),
		fixture({ monitoring: monitorInput.replace('MonitorInput', 'MonitorDisk') }), fixture({ monitoring: monitorInput.replace('MonitorInput', 'MonitorAuto') }),
		fixture({ monitoring: monitorInput.replace('MonitorInput', 'MonitorCue') }), fixture({ monitoring: monitorInput + monitorInput }),
		fixture({ monitoring: animatedMonitor }), fixture({ monitoring: slavedMonitor }),
		fixture().replace(monitorInput, `${monitorInput}<TriggerBox><Trigger region="40" index="0"/></TriggerBox>`),
		fixture().replace('<Playlist id="39" name="Return" type="audio" orig-track-id="99"/>', '<Playlist id="39" name="Return" type="audio" orig-track-id="99"><Region id="59" type="audio" source-0="10" position="0" start="0" length="1200"/></Playlist>'),
		fixture().replace('<Playlist id="39" name="Return" type="audio" orig-track-id="99"/>', ''),
		fixture().replace('<Port name="Return/audio_in 2" type="audio"></Port>', '<Port name="Return/audio_in 2" type="audio"><ExtConnection other="system:capture_2"/></Port>'),
		fixture().replace('other="Return/audio_in 1"', 'other="Return/audio_in 2"')]) {
		const imported = await open(xml);
		assert.ok(imported.project.tracks.some(track => track.type === 'audio' && track.name === 'Return'));
		assert.ok(!imported.project.mixer.groups.some(group => group.name === 'Return'));
		assert.ok(imported.items.some(item => item.code === 'ardour.routing-target-missing' && item.data.target === '99'));
		assert.ok(!imported.items.some(item => item.code === 'ardour.input-monitoring-converted'));
		assertPcmChannelsEqual(imported.pcm, expectedPcm(0));
	}
});
