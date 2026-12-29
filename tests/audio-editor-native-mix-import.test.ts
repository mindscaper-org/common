/* SPDX-License-Identifier: AGPL-3.0-only */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTimelineInterchange } from '../src/common/editor/timeline-interchange-import.ts';
import { buildTimelineInterchangeProject } from '../src/common/editor/timeline-interchange-project.ts';
import { createSoundscaperProject, loadSoundscaperProject } from '../src/soundscaper/editor-project.ts';
import type { SignatureMap } from '../src/common/editor/musical-grid.ts';
import type { AudioTrackLeaf, AudioClipLeaf } from '../src/common/editor/project-media-types.ts';
import type { AutomationLaneV21 } from '../src/common/editor/automation-lane-v21.ts';
import { createFramescaperProject } from '../src/framescaper/editor-project.ts';
import { evaluateAutomationLaneAtFrameV21 } from '../src/common/editor/automation-lane-v21.ts';
import { parseScapeProjectDocument, serializeScapeProjectDocument } from '../src/common/editor/scape-project-document.ts';
import { ardourSession, soundcraftSession } from './helpers/native-daw-import-fixtures.ts';
import { createFixtureArray } from './helpers/generated-fixture-arrays.ts';

function read(name: string, text: string, sampleRate?: number) {
	let ordinal = 0;
	const document = parseTimelineInterchange(name, text);
	const plan = buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++ordinal}`, sampleRate });
	return { document, plan, project: createSoundscaperProject({ ...plan.project, mixer: plan.production.mixer }) };
}

test('SoundCraft imports gain/pan/mute/send curves, clip envelopes, buses and opaque effect state', () => {
	const fixture = soundcraftSession();
	const session = { ...fixture, busses: [{ id: 80, name: 'Reverb', format: 'Stereo' }], tracks: fixture.tracks.map(track => ({ ...track,
		mixer: { ...track.mixer, sends: [{ target: { Bus: 80 }, level_db: -6, active: true }], inserts: [{ plugin: 'clap:org.example.echo', state: 'AQID', params: { mix: .3 }, active: true, bypass: false }] },
		automation: [{ param: 'Volume', enabled: true, points: [{ at: 0, value: -20 }, { at: 48000, value: 0 }] },
			{ param: { Pan: 0 }, enabled: true, points: [{ at: 0, value: -.5 }, { at: 48000, value: .5 }] },
			{ param: 'Mute', enabled: true, points: [{ at: 0, value: 0 }, { at: 48000, value: 1 }] },
			{ param: { SendLevel: 0 }, enabled: true, points: [{ at: 0, value: -20 }, { at: 48000, value: 0 }] }],
		playlists: track.playlists.map(list => ({ ...list, clips: list.clips.map(clip => ({ ...clip, gain_env: [[0, -20], [24000, 0]] })) })),
	})) };
	const { project } = read('Mix.scraft', JSON.stringify(session));
	assert.equal(project.mixer.groups[0]?.name, 'Reverb');
	assert.equal(project.mixer.edges.filter(edge => edge.kind === 'send').length, 1);
	assert.equal((project.automationLanes as readonly AutomationLaneV21[]).length, 4);
	assert.ok(Math.abs(evaluateAutomationLaneAtFrameV21(project.automationLanes[0]!, 24000, { sampleRate: 48000 })! - 10 ** (-10 / 20)) < 2e-5);
	assert.equal((project.tracks[0] as unknown as AudioTrackLeaf).effects[0]?.type, 'missing');
	assert.match(JSON.stringify((project.tracks[0] as unknown as AudioTrackLeaf).effects[0]), /AQID/u);
	const envelope = (project.clips[0] as unknown as AudioClipLeaf).envelope;
	assert.ok(envelope && envelope.length > 2);
	assert.equal(envelope[0]?.value, .1);
});

test('Ardour imports track gain/pan/mute automation, region envelopes, bus routing and processors', () => {
	const xml = ardourSession().replace('<Processor type="amp"><Controllable name="gaincontrol" value="0.5"/></Processor>',
		'<Processor type="amp"><Controllable name="gaincontrol" value="0.5"/><Automation><AutomationList automation-id="gain" interpolation-style="Linear" state="Play"><events>0 .2\n48000 .8</events></AutomationList></Automation></Processor><Processor id="fx1" type="lv2" name="Echo"><lv2 uri="urn:example:echo"/></Processor><IO direction="Output"><Port name="Dialogue/audio_out 1"><Connection other="Bus/audio_in 1"/></Port></IO>')
		.replace('</Routes>', '<Route id="50" name="Bus" default-type="audio"><Processor type="amp"><Controllable name="gaincontrol" value=".6"/></Processor></Route></Routes>')
		.replace('muted="0"/>', 'muted="0"><Envelope><AutomationList interpolation-style="Linear"><events>0 .1\n24000 1</events></AutomationList></Envelope></Region>');
	const { project } = read('Mix.ardour', xml);
	assert.equal(project.mixer.groups[0]?.name, 'Bus');
	assert.equal((project.automationLanes as readonly AutomationLaneV21[]).length, 1);
	assert.equal(evaluateAutomationLaneAtFrameV21(project.automationLanes[0]!, 24000, { sampleRate: 48000 }), .5);
	assert.equal((project.tracks[0] as unknown as AudioTrackLeaf).effects[0]?.type, 'missing');
	assert.equal((project.clips[0] as unknown as AudioClipLeaf).envelope[0]?.value, .1);
	assert.ok(project.mixer.edges.some(edge => edge.source.kind === 'track' && edge.destination.kind === 'mixer-node'));
});

function ardourTrimAndFader(trimEvents: string, interpolation = 'Linear') {
	return ardourSession().replace('<Processor type="amp"><Controllable name="gaincontrol" value="0.5"/></Processor>', `
		<IO direction="Input" gain=".8"/>
		<Processor type="trim"><Controllable name="gaincontrol" value=".125"/>
			<Automation><AutomationList automation-id="trim" interpolation-style="${interpolation}" state="Play"><events>${trimEvents}</events></AutomationList></Automation></Processor>
		<Processor type="amp"><Controllable name="gaincontrol" value=".5"/>
			<Automation><AutomationList automation-id="gain" state="Play"><events>0 .25\n48000 .75</events></AutomationList></Automation></Processor>`);
}

for (const held of [false, true]) test(`Ardour combines active ${held ? 'held' : 'linear'} trim and fader automation`, () => {
	const { project, plan } = read('Mix.ardour', ardourTrimAndFader(held ? '0 .5\n24000 1' : '0 .5\n48000 1', held ? 'Discrete' : 'Linear'));
	assert.equal(project.tracks[0]?.gain, .05);
	assert.equal(project.automationLanes.length, 1);
	const lane = project.automationLanes[0]!;
	assert.equal(lane.address.kind, 'strip');
	assert.equal(lane.address.parameterId, 'gain');
	for (const frame of [0, 12005, 23999, 24000, 36011, 48000]) {
		const trim = held ? frame < 24000 ? .5 : 1 : .5 + frame / 96000;
		const fader = .25 + frame / 96000;
		assert.ok(Math.abs(evaluateAutomationLaneAtFrameV21(lane, frame, { sampleRate: 48000 })! - .8 * trim * fader) < 1e-5, `frame ${String(frame)}`);
	}
	assert.ok(!plan.report.items.some(item => item.code === 'ardour.combined-gain-automation-omitted'));
});

test('Ardour combined gain retains a discrete jump on a higher-rate project grid', () => {
	const { project } = read('Mix.ardour', ardourTrimAndFader('0 .5\n24000 1', 'Discrete'), 96000);
	const lane = project.automationLanes[0]!;
	assert.ok(Math.abs(evaluateAutomationLaneAtFrameV21(lane, 47999, { sampleRate: 96000 })! - .2) < 1e-5);
	assert.ok(Math.abs(evaluateAutomationLaneAtFrameV21(lane, 48000, { sampleRate: 96000 })! - .4) < 1e-5);
});

test('Ardour retains readable fader automation when trim automation has no usable clock', () => {
	const xml = ardourTrimAndFader('b0 .5\nb1920 1').replace('</Pannable>', '<Automation><AutomationList automation-id="pan-azimuth" state="Play"><events>0 .25\n48000 .75</events></AutomationList></Automation></Pannable>');
	const { project, plan } = read('Mix.ardour', xml);
	assert.equal(project.automationLanes.length, 2);
	const gain = project.automationLanes.find(lane => lane.address.parameterId === 'gain')!;
	assert.deepEqual(gain.points.map(point => point.position), [0, 48000]);
	assert.ok(Math.abs(gain.points[0]!.value - .025) < 1e-8);
	assert.ok(Math.abs(gain.points[1]!.value - .075) < 1e-8);
	assert.ok(plan.report.items.some(item => item.code === 'ardour.automation-clock-unsupported'));
	assert.ok(!plan.report.items.some(item => item.code === 'ardour.combined-gain-automation-omitted'));
});

function denseArdourEvents(repeat: number, count = 4200) {
	return createFixtureArray(count, (index) => `${index * 4} ${Math.floor(index / repeat) % 2 ? '.25' : '.75'}`).join('\n');
}

test('Ardour imports a dense held gain curve when redundant held points can be removed exactly', () => {
	const list = `<Automation><AutomationList automation-id="gain" interpolation-style="Discrete" state="Play"><events>${denseArdourEvents(2)}</events></AutomationList></Automation>`;
	const { project, plan } = read('Mix.ardour', ardourSession().replace('</Processor>', `${list}</Processor>`));
	const lane = project.automationLanes[0]!;
	assert.ok(lane.points.length <= 4096);
	for (let frame = 0; frame < 16804; frame += 1) {
		const heldPoint = Math.min(2099, Math.floor(frame / 8));
		assert.equal(evaluateAutomationLaneAtFrameV21(lane, frame, { sampleRate: 48000 }), heldPoint % 2 ? .25 : .75);
	}
	assert.ok(!plan.report.items.some(item => item.code === 'ardour.automation-capacity-omitted'));
});

test('Ardour imports the remaining mix and preserves an irreducible bus curve in inactive project data', () => {
	const list = `<Automation><AutomationList automation-id="gain" interpolation-style="Discrete" state="Play"><events>${denseArdourEvents(1)}</events></AutomationList></Automation>`;
	const xml = ardourSession().replace('</Processor>', '<Automation><AutomationList state="Play"><events>0 .25\n48000 .5</events></AutomationList></Automation></Processor>')
		.replace('</Routes>', `<Route id="21" name="Dense bus" default-type="audio"><Processor type="amp"><Controllable name="gaincontrol" value=".125"/>${list}</Processor></Route></Routes>`);
	const { project, plan } = read('Mix.ardour', xml);
	assert.equal(project.clips.length, 1);
	const bus = project.mixer.groups.find(strip => strip.name === 'Dense bus')!;
	assert.equal(bus.gain, .125);
	assert.deepEqual(project.automationLanes.map(lane => lane.address), [{ kind: 'strip', strip: { kind: 'track', id: project.tracks[0]!.id }, parameterId: 'gain' }]);
	const warning = plan.report.items.find(item => item.code === 'ardour.automation-capacity-omitted');
	assert.equal(warning?.severity, 'warning');
	assert.equal(warning?.data.retainedCurve, true);
	const extensions = project.opaqueExtensions;
	assert.ok(extensions && typeof extensions === 'object' && 'soundscaper.interchange-automation' in extensions);
	const retained = extensions['soundscaper.interchange-automation'];
	assert.ok(retained && typeof retained === 'object' && 'curves' in retained && Array.isArray(retained.curves));
	const curve: unknown = retained.curves[0];
	assert.ok(curve && typeof curve === 'object' && 'points' in curve && typeof curve.points === 'string');
	const retainedPoints = JSON.parse(curve.points) as { frame: number; value: number; interpolation: string }[];
	assert.equal(retainedPoints.length, 4200);
	assert.deepEqual(retainedPoints.at(-1), { frame: 16796, value: .25, interpolation: 'hold' });
	const reopened = loadSoundscaperProject(parseScapeProjectDocument(serializeScapeProjectDocument(project)));
	assert.deepEqual(reopened.project.opaqueExtensions, project.opaqueExtensions);
});

test('a dense Ardour clip envelope uses the existing clip envelope representation', () => {
	const envelope = `<Envelope><AutomationList interpolation-style="Discrete"><events>${denseArdourEvents(1)}</events></AutomationList></Envelope>`;
	const { project } = read('Mix.ardour', ardourSession().replace('muted="0"/>', `muted="0">${envelope}</Region>`));
	const points = (project.clips[0] as unknown as AudioClipLeaf).envelope;
	assert.equal(points.length, 8400);
	assert.deepEqual(points.slice(0, 4), [{ frame: 0, value: .75 }, { frame: 3, value: .75 }, { frame: 4, value: .25 }, { frame: 7, value: .25 }]);
	assert.deepEqual(points.at(-1), { frame: 24000, value: .25 });
	const reopened = loadSoundscaperProject(parseScapeProjectDocument(serializeScapeProjectDocument(project)));
	assert.deepEqual((reopened.project as typeof project).clips[0]?.envelope, points);
});

test('Ardour preserves a cut when its envelope alone exceeds the project traversal budget', () => {
	const envelope = `<Envelope><AutomationList interpolation-style="Discrete"><events>${denseArdourEvents(1, 17000)}</events></AutomationList></Envelope>`;
	const xml = ardourSession().replace('length="24000"', 'length="80000"').replace('muted="0"/>', `muted="0">${envelope}</Region>`);
	const { project, plan } = read('Mix.ardour', xml);
	const clip = project.clips[0] as unknown as AudioClipLeaf;
	assert.equal(clip.durationFrames, 80000);
	assert.equal(clip.gain, .75);
	assert.deepEqual(clip.envelope, []);
	assert.ok(plan.report.items.some(item => item.code === 'ardour.envelope-capacity-omitted'));
});

test('Framescaper retains the same native mix graph and automation during product construction', () => {
	const session = soundcraftSession();
	const track = session.tracks[0]!;
	const authored = { ...session, tracks: [{ ...track, automation: [{ param: 'Volume', enabled: true, points: [{ at: 0, value: -20 }, { at: 48000, value: 0 }] }] }] };
	const { plan } = read('Mix.scraft', JSON.stringify(authored));
	const project = createFramescaperProject(undefined, plan.project);
	assert.equal((project.automationLanes as readonly AutomationLaneV21[]).length, 1);
	assert.deepEqual(project.mixer, plan.production.mixer);
});

test('SoundCraft recovers aux/master strips, marker ranges and stepped tempo metadata', () => {
	const session = soundcraftSession(); const source = session.tracks[0]!;
	const { project } = read('Mix.scraft', JSON.stringify({ ...session,
		busses: [{ id: 80, name: 'Wet input', format: 'Stereo' }],
		tempo: { tempos: [{ tick: 0, bpm: 100 }, { tick: 1920, bpm: 140 }], meters: [{ tick: 0, numerator: 3, denominator: 4 }, { tick: 5760, numerator: 5, denominator: 8 }] },
		markers: [{ name: 'Verse', start: 4800, end: 4800 }, { name: 'Chorus', start: 24000, end: 48000 }],
		tracks: [source, { ...source, id: 21, name: 'Reverb return', kind: 'Aux', playlists: [], mixer: { ...source.mixer, input: { Bus: 80 }, volume_db: -12, solo: false } },
			{ ...source, id: 22, name: 'Master', kind: 'Master', playlists: [], mixer: { ...source.mixer, volume_db: -3, solo: false } }],
	}));
	assert.equal(project.mixer.groups.length, 2);
	assert.ok(project.mixer.groups.some(bus => bus.name === 'Reverb return'));
	assert.ok(Math.abs(project.master.gain - 10 ** (-3 / 20)) < 1e-8);
	assert.deepEqual(project.timelineAnnotations.map(marker => [marker.name, marker.kind]), [['Verse', 'marker'], ['Chorus', 'region']]);
	assert.deepEqual(project.tempoMap.events.map(event => event.bpm.num / event.bpm.den), [100, 140]);
	assert.deepEqual((project.signatureMap as unknown as SignatureMap).events.map(event => [event.bar, event.numerator, event.denominator]), [[0, 3, 4], [2, 5, 8]]);
});

test('SoundCraft folders retain ancestry and a single structural mute gate', () => {
	const session = soundcraftSession(), track = session.tracks[0]!;
	const { project } = read('Folders.scraft', JSON.stringify({ ...session, tracks: [
		{ ...track, folder: 90 }, { ...track, id: 90, kind: 'Folder', name: 'Dialogue folder', playlists: [], mixer: { ...track.mixer, mute: true } },
	] }));
	const folder = project.trackFolders[0]; assert.ok(folder);
	assert.equal(folder.name, 'Dialogue folder'); assert.equal(folder.mute, true);
	assert.equal(project.sequences[0]?.trackNodes.find(node => node.kind === 'track')?.parentFolderId, folder.id);
	assert.equal(project.mixer.groups.find(bus => bus.id === folder.id)?.mute, false);
});
