/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createExportActionGroup } from '../src/common/editor/controller/export/export-action-group.ts';
import { createMidiClip, createMidiTrack } from '../src/common/editor/midi-factory.ts';
import { createAudioClip, createAudioSource, createAudioTrack } from '../src/common/editor/project-media-factory.ts';
import { parseEdlTimeline } from '../src/common/editor/timeline-interchange-edl-import.ts';
import { parseFcpxmlTimeline } from '../src/common/editor/timeline-interchange-fcpxml-import.ts';
import { parseOtioTimeline } from '../src/common/editor/timeline-interchange-otio-import.ts';
import { createSoundscaperProject } from '../src/soundscaper/editor-project.ts';

for (const [format, method, parse] of [
	['edl', 'exportEdl', parseEdlTimeline],
	['fcpxml', 'exportFcpxml', parseFcpxmlTimeline],
	['otio', 'exportOtio', parseOtioTimeline],
] as const) void test(`${format.toUpperCase()} MIDI report follows the delivered sequence`, async () => {
	const audio = createAudioSource({ id: 'voice', name: 'Voice.wav', frameCount: 48_000, channelCount: 1 });
	const music = createAudioSource({ id: 'music', name: 'Music.wav', frameCount: 48_000, channelCount: 1 });
	const voice = createAudioClip({ id: 'voice-clip', sourceId: audio.id, durationFrames: 48_000, sourceDurationFrames: 48_000 });
	const score = createMidiClip({ id: 'score-clip', sourceId: music.id, durationFrames: 48_000, sourceDurationFrames: 48_000,
		notes: [{ id: 'on', channel: 0, pitch: 60, velocity: 100, startFrame: 0, durationFrames: 24_000 }] });
	const project = createSoundscaperProject({ id: 'interchange', sampleRate: 48_000, sources: [audio, music], clips: [voice, score],
		tracks: [createAudioTrack({ id: 'voice-track', name: 'Voice track', clipIds: [voice.id] }),
			createMidiTrack({ id: 'score-track', name: 'Score track', clipIds: [score.id] })],
		primarySequenceId: 'programme', sequences: [{ id: 'programme', trackIds: ['voice-track'] }, { id: 'music', trackIds: ['score-track'] }],
	});
	const actions = createExportActionGroup({ getProject: () => project, state: {}, persistSetting: () => undefined, handleExportAction: () => undefined });
	const code = `${format}.midi-authoring-converted`;
	const dialogue = await actions[method]();
	assert.ok(dialogue);
	assert.equal(parse(dialogue.text).tracks.flatMap(track => track.clips).length, 1);
	assert.equal(dialogue.report.items.some(item => item.code === code), false);

	const scored = await actions[method]({ sequenceId: 'music' });
	assert.ok(scored);
	assert.equal(parse(scored.text).tracks.flatMap(track => track.clips).length, 1);
	const [item] = scored.report.items.filter(item => item.code === code);
	assert.equal(item?.scope.id, 'score-track');
	assert.equal(item?.disposition, 'converted');
	assert.equal(item?.data.notes, 1);
});
