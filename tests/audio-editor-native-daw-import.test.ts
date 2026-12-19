/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTimelineInterchange } from '../src/common/editor/timeline-interchange-import.ts';
import { buildTimelineInterchangeProject } from '../src/common/editor/timeline-interchange-project.ts';
import { createCurrentAudioEditorProject } from '../src/common/editor/project-current.ts';
import { ardourSession, soundcraftSession } from './helpers/native-daw-import-fixtures.ts';
import { ardourTempoRamp } from './helpers/project-midi-import-fixtures.ts';

function project(fileName: string, text: string) {
	let next = 0;
	const document = parseTimelineInterchange(fileName, text);
	const plan = buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++next}` });
	return { document, plan, project: createCurrentAudioEditorProject(plan.project) };
}

for (const modern of [false, true]) test(`Ardour ${modern ? 'superclock' : 'sample'} timing imports only the active audio playlist`, () => {
	const result = project('voice.ardour', ardourSession(modern));
	assert.equal(result.project.title, 'Native session');
	assert.equal(result.project.sampleRate, 48000);
	assert.equal(result.project.clips.length, 1);
	const clip = result.project.clips[0]!;
	assert.equal(clip.timelineStartFrame, 24000);
	assert.equal(clip.durationFrames, 24000);
	assert.equal(clip.sourceStartFrame, 12000);
	assert.equal(clip.gain, 0.75);
	assert.equal(result.project.tracks[0]!.name, 'Dialogue');
	assert.equal(result.project.tracks[0]!.gain, 0.5);
	assert.equal(result.project.tracks[0]!.pan, -0.5);
	assert.equal(result.project.tracks[0]!.solo, true);
	assert.equal(result.document.media[0]!.path, 'interchange/Native session/audiofiles/voice.wav');
	assert.ok(result.plan.report.items.some(item => item.code === 'ardour.media-missing'));
});

for (const [format, num, den, dropFrame] of [
	['timecode_25', 25, 1, false], ['timecode_24976', 25000, 1001, false], ['timecode_2997drop', 30000, 1001, true],
] as const) test(`Ardour preserves its ${format} session timecode standard without moving edits`, () => {
	const xml = ardourSession(true).replace('<Sources>', `<Config><Option name="timecode-format" value="${format}"/>
		<Option name="slave-timecode-offset" value="-02:00:00:00"/>
		<Option name="timecode-generator-offset" value="01:00:00:00"/></Config><Sources>`);
	const result = project('voice.ardour', xml);
	assert.deepEqual(result.project.sequences[0]?.rate, { num, den });
	assert.equal(result.project.sequences[0]?.dropFrame, dropFrame);
	assert.equal(result.document.startFrameCount, 0, 'external synchronization offsets do not set timeline zero');
	assert.equal(result.project.clips[0]?.timelineStartFrame, 24000);
	assert.ok(!result.plan.report.items.some(item => item.code === 'ardour.sequence-clock-converted'));
});

test('Ardour reports conversion of the unsupported true-30 fps drop-frame standard', () => {
	const result = project('voice.ardour', ardourSession(true).replace('<Sources>',
		'<Config><Option name="timecode-format" value="timecode_30drop"/></Config><Sources>'));
	assert.deepEqual(result.project.sequences[0]?.rate, { num: 30, den: 1 });
	assert.equal(result.project.sequences[0]?.dropFrame, false);
	assert.ok(result.plan.report.items.some(item => item.code === 'ardour.sequence-clock-converted'));
});

test('SoundCraft v1 retains active playlist, sample offsets, mix controls and fade lengths', () => {
	const result = project('voice.SCRAFT', JSON.stringify(soundcraftSession()));
	assert.equal(result.project.clips.length, 1);
	const clip = result.project.clips[0]!;
	assert.equal(clip.timelineStartFrame, 24000);
	assert.equal(clip.durationFrames, 24000);
	assert.equal(clip.sourceStartFrame, 12000);
	assert.equal(clip.fadeInFrames, 240);
	assert.equal(clip.fadeOutFrames, 480);
	assert.ok(Math.abs(clip.gain - 10 ** (-3 / 20)) < 1e-6);
	assert.ok(Math.abs(Number(result.project.tracks[0]!.gain) - 10 ** (-6 / 20)) < 1e-6);
	assert.equal(result.project.tracks[0]!.pan, -0.5);
	assert.equal(result.project.tracks[0]!.solo, true);
	assert.deepEqual(result.document.rate, { num: 25, den: 1 });
	assert.ok(result.plan.report.items.some(item => item.code === 'soundcraft.fade-curve-converted'));
});

test('SoundCraft keeps offline audio on its declared native sample clock and channel layout', () => {
	const session = soundcraftSession();
	Object.assign(session.sources[0]!, { frames: 44100, sample_rate: 44100 });
	const result = project('voice.scraft', JSON.stringify(session));
	const source = result.project.sources[0]!;
	assert.deepEqual([source.sampleRate, source.frameCount, source.channelCount], [44100, 44100, 1]);
	const clip = result.project.clips[0]!;
	assert.deepEqual([clip.timelineStartFrame, clip.durationFrames, clip.sourceStartFrame, clip.sourceDurationFrames],
		[24000, 24000, 11025, 22050]);
	assert.ok(result.plan.report.items.some(item => item.code === 'soundcraft.media-missing'));
});

test('SoundCraft accepts a signed drop-frame timecode origin without moving audio edits', () => {
	const session = { ...soundcraftSession(), frame_rate: 'Fps29_97Drop', timecode_start: -2_882_880 };
	const result = project('voice.scraft', JSON.stringify(session));
	assert.equal(result.document.startFrameCount, -1_800);
	assert.equal(result.document.dropFrame, true);
	assert.deepEqual(result.project.sequences[0]?.startTimecode,
		{ negative: true, hours: 0, minutes: 1, seconds: 0, frames: 2 });
	assert.equal(result.project.clips[0]?.timelineStartFrame, 24000);
});

test('SoundCraft retains an empty track when its selected playlist is missing', () => {
	const session = soundcraftSession();
	session.tracks.push({ ...session.tracks[0]!, id: 21, name: 'Unavailable take', active_playlist: 9 });
	const result = project('voice.scraft', JSON.stringify(session));
	assert.deepEqual(result.document.tracks.map(track => [track.name, track.clips.length]), [['Dialogue', 1], ['Unavailable take', 0]]);
	assert.equal(result.project.clips.length, 1);
	assert.ok(Math.abs(Number(result.project.tracks[1]!.gain) - 10 ** (-6 / 20)) < 1e-6);
	assert.ok(result.plan.report.items.some(item => item.code === 'soundcraft.active-playlist-unavailable' && item.data.trackId === '21'));
});

test('SoundCraft rejects unknown versions, unsafe samples, duplicate sources and malformed playlist indices', () => {
	const read = (value: unknown) => parseTimelineInterchange('voice.scraft', JSON.stringify(value));
	const session = soundcraftSession();
	assert.throws(() => read({ ...session, format_version: 2 }), /version/iu);
	assert.throws(() => read({ ...session, sources: [...session.sources, ...session.sources] }), /duplicate/iu);
	session.tracks[0]!.active_playlist = -1;
	assert.throws(() => read(session), /playlist/iu);
	session.tracks[0]!.active_playlist = 1;
	session.tracks[0]!.playlists[1]!.clips[0]!.start = Number.MAX_SAFE_INTEGER + 1;
	assert.throws(() => read(session), /safe|sample/iu);
});

test('Ardour refuses unsafe XML', () => {
	assert.throws(() => parseTimelineInterchange('voice.ardour', '<!DOCTYPE Session SYSTEM "file:///etc/passwd"><Session/>'), /doctype|declaration/iu);
});

test('Ardour keeps sample-timed audio when another region has unresolvable beat timing', () => {
	const xml = ardourSession().replace('</Playlist>', '<Region id="41" name="Beat cut" source-0="10" position="b1920" start="0" length="12000"/></Playlist>');
	const result = project('voice.ardour', xml);
	assert.deepEqual(result.project.clips.map(clip => [clip.title, clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames]),
		[['Phrase', 24_000, 12_000, 24_000]]);
	const issue = result.plan.report.items.find(item => item.code === 'ardour.audio-region-clock-omitted');
	assert.equal(issue?.data.regionId, '41');
});

test('Ardour keeps sample-timed fades and cuts when beat-timed clip controls cannot be projected', () => {
	const xml = ardourSession().replace('muted="0"/>', `muted="0">
		<FadeIn><AutomationList><events>0 0\n1200 1</events></AutomationList></FadeIn>
		<FadeOut><AutomationList><events>b0 1\nb960 0</events></AutomationList></FadeOut>
		<Envelope><AutomationList><events>b0 0.5\nb1920 0.75</events></AutomationList></Envelope>
		</Region>`);
	const result = project('voice.ardour', xml);
	assert.deepEqual(result.project.clips.map(clip => [clip.timelineStartFrame, clip.durationFrames, clip.fadeInFrames, clip.fadeOutFrames]),
		[[24_000, 24_000, 1_200, 0]]);
	assert.deepEqual(result.plan.report.items.filter(item => item.code === 'ardour.audio-control-clock-omitted').map(item => item.data.control).sort(),
		['envelope', 'fade-out']);
});

test('Ardour resolves beat-authored audio, gain automation and locations through the session ramp', () => {
	const xml = ardourSession(true)
		.replace('</Sources>', `</Sources><TempoMap superclocks-per-second="282240000"><Tempos>${ardourTempoRamp()}</Tempos></TempoMap>`)
		.replace('position="a141120000"', 'position="b3840"')
		.replace('length="a141120000@a141120000"', 'length="b3840@b3840"')
		.replace('</Processor>', '<Automation><AutomationList state="Play"><events>b3840 0.5\nb5760 0.75</events></AutomationList></Automation></Processor>')
		.replace('</Session>', '<Locations><Location name="Cue" start="b5760" end="b5760"/></Locations></Session>');
	const result = project('ramp.ardour', xml);
	const clip = result.project.clips[0]!;
	assert.deepEqual([clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames], [55235, 12000, 77849]);
	assert.deepEqual(result.document.markers, [{ name: 'Cue', frame: 90241 }]);
	assert.deepEqual(result.document.tracks[0]?.automation?.[0]?.points.map(point => [point.frame, point.value]), [[55235, 0.5], [90241, 0.75]]);
});

test('Ardour split stereo preserves both source files on left and right tracks', () => {
	const xml = ardourSession().replace('</Sources>', '<Source id="11" name="voice-R.wav" type="audio" channel="0"/></Sources>')
		.replace('source-0="10" channels="1"', 'source-0="10" source-1="11" channels="2"');
	const result = project('voice.ardour', xml);
	assert.equal(result.project.clips.length, 2);
	assert.equal(result.project.sources.length, 2);
	assert.deepEqual(result.project.tracks.map(track => track.pan), [-1, 1]);
	assert.deepEqual(result.project.clips.map(clip => clip.timelineStartFrame), [24000, 24000]);
	assert.ok(result.plan.report.items.some(item => item.code === 'ardour.split-stereo-converted'));
});

test('Ardour interleaved stereo references share a single source and clip', () => {
	const xml = ardourSession().replace('</Sources>', '<Source id="11" name="voice.wav" type="audio" channel="1"/></Sources>')
		.replace('source-0="10" channels="1"', 'source-0="10" source-1="11" channels="2"');
	const result = project('voice.ardour', xml);
	assert.equal(result.project.clips.length, 1);
	assert.equal(result.project.sources.length, 1);
});

for (const kind of ['audio', 'midi'] as const) test(`Ardour retains an empty ${kind} track when its selected playlist is missing`, () => {
	const xml = ardourSession().replace('</Routes>',
		`<Route id="21" name="Unavailable take" default-type="${kind}" ${kind}-playlist="999">
		<Processor type="amp"><Controllable name="gaincontrol" value="0.25"/></Processor></Route></Routes>`);
	const result = project('voice.ardour', xml);
	assert.deepEqual(result.document.tracks.map(track => [track.name, track.clips.length]), [['Dialogue', 1], ['Unavailable take', 0]]);
	assert.equal(result.project.clips.length, 1);
	assert.equal(result.document.tracks[1]?.midi === true, kind === 'midi');
	assert.equal(result.project.tracks[1]?.gain, 0.25);
	assert.ok(result.plan.report.items.some(item => item.code === `ardour.${kind}-playlist-unavailable` && item.data.playlistId === '999'));
	assert.ok(result.plan.report.items.some(item => item.code === 'ardour.alternate-playlists-omitted'));
});

test('Ardour malformed superclock durations are refused', () => {
	assert.throws(() => project('voice.ardour', ardourSession(true).replace('a141120000@a141120000', 'a141120000@broken')), /time/iu);
});

test('legacy Ardour diskstream playlists use IO identity and sample trims', () => {
	const xml = '<Session version="2.0.0" name="Legacy" sample-rate="44100"><Sources><Source id="1" name="voice.wav" channel="0"/></Sources>'
		+ '<DiskStreams><AudioDiskstream id="3" playlist="Voice"/></DiskStreams><Routes><Route diskstream-id="3" muted="no" soloed="yes">'
		+ '<IO id="2" name="Voice" gain="0.5"><Panner><StreamPanner x="0.25"/></Panner></IO></Route></Routes><Playlists><Playlist name="Voice">'
		+ '<Region id="4" name="Legacy phrase" source-0="1" start="11025" position="22050" length="22050" scale-gain="0.25"/>'
		+ '</Playlist></Playlists></Session>';
	const result = project('voice.ardour', xml);
	assert.equal(result.project.clips[0]!.timelineStartFrame, 22050);
	assert.equal(result.project.clips[0]!.sourceStartFrame, 11025);
	assert.equal(result.project.clips[0]!.gain, 0.25);
	assert.equal(result.project.tracks[0]!.name, 'Voice');
	assert.equal(result.project.tracks[0]!.pan, -0.5);
	assert.equal(result.project.tracks[0]!.solo, true);
});

test('Ardour keeps the selected physical channel when another declared channel has no reference', () => {
	const selected = ardourSession().replace('channel="0"', 'channel="1"');
	assert.deepEqual(project('voice.ardour', selected).document.media[0]?.channelIndices, [1]);
	const recovered = project('voice.ardour', selected.replace('source-0="10" channels="1"', 'source-1="10" channels="2"'));
	assert.deepEqual(recovered.document.media.map(media => [media.missingSourceRecord, media.path, media.channelIndices]),
		[[true, '', undefined], [undefined, 'interchange/Native session/audiofiles/voice.wav', [1]]]);
	assert.deepEqual(recovered.project.tracks.map(track => track.pan), [-1, 1]);
});

test('Ardour retains the crop of an audio region without any source reference', () => {
	const result = project('voice.ardour', ardourSession().replace('source-0="10" channels="1"', ''));
	assert.equal(result.document.media[0]?.missingSourceRecord, true);
	assert.equal(result.document.media[0]?.path, '');
	assert.deepEqual(result.project.clips.map(clip => [clip.timelineStartFrame, clip.sourceStartFrame, clip.durationFrames]), [[24_000, 12_000, 24_000]]);
});

test('legacy Ardour empty diskstream playlists remain empty tracks', () => {
	const xml = '<Session version="2.0.0" sample-rate="44100"><DiskStreams><AudioDiskstream id="3" playlist="Empty"/></DiskStreams>'
		+ '<Routes><Route diskstream-id="3"><IO id="2" name="Empty"/></Route></Routes><Playlists/></Session>';
	const result = project('empty.ardour', xml);
	assert.equal(result.project.tracks.length, 1);
	assert.equal(result.project.clips.length, 0);
});

test('Ardour overlapping layers remain cuts with a reported mixing limitation', () => {
	const xml = ardourSession().replace('</Playlist>', '<Region id="41" source-0="10" position="24000" start="0" length="12000"/></Playlist>');
	const result = project('overlap.ardour', xml);
	assert.equal(result.project.clips.length, 2);
	assert.ok(result.plan.report.items.some(item => item.code === 'ardour.layering-omitted'));
});

test('SoundCraft omitted processing and automation are reported while muted clips stay silent', () => {
	const session = soundcraftSession() as Record<string, unknown>;
	const tracks = session.tracks as Record<string, unknown>[];
	const track = tracks[0]!;
	track.automation = [{}];
	track.mixer = { ...(track.mixer as object), inserts: [{ plugin: 'eq7' }], mute: true };
	const playlists = track.playlists as { clips: Record<string, unknown>[] }[];
	playlists[1]!.clips[0]!.muted = true;
	session.markers = [{ name: 'Verse' }];
	const result = project('voice.scraft', JSON.stringify(session));
	assert.equal(result.project.clips[0]!.gain, 0);
	assert.equal(result.project.tracks[0]!.mute, true);
	for (const code of ['soundcraft.effect-state-preserved', 'soundcraft.markers-omitted']) {
		assert.ok(result.plan.report.items.some(item => item.code === code));
	}
});

test('SoundCraft gain limiting is reported and decoded source rate controls trim frames', () => {
	const session = soundcraftSession();
	session.tracks[0]!.mixer.volume_db = 60;
	const document = parseTimelineInterchange('voice.scraft', JSON.stringify(session));
	let next = 0;
	const plan = buildTimelineInterchangeProject(document, { createStableId: prefix => `${prefix}-${++next}`,
		media: new Map([['10', { kind: 'audio', sampleRate: 96000, frameCount: 96000, channelCount: 1 }]]) });
	const imported = createCurrentAudioEditorProject(plan.project);
	assert.equal(imported.clips[0]!.sourceStartFrame, 24000);
	assert.equal(imported.clips[0]!.durationFrames, 24000);
	assert.equal(imported.tracks[0]!.gain, 4);
	assert.ok(plan.report.items.some(item => item.code === 'soundcraft.gain-clamped'));
});

test('SoundCraft refuses excessive nesting even in ignored fields', () => {
	let nested: unknown = {};
	for (let index = 0; index < 70; index++) nested = { nested };
	assert.throws(() => parseTimelineInterchange('voice.scraft', JSON.stringify({ ...soundcraftSession(), nested })), /depth/iu);
});
