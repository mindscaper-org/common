/* SPDX-License-Identifier: AGPL-3.0-only */

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAllegroFile } from '../src/common/editor/allegro-file.ts';
import { isDeliveryReport } from '../src/common/editor/delivery-report.ts';
import { parseMidiFile, writeMidiFile } from '../src/common/editor/midi-file.ts';
import type { MidiFileDocument, MidiFileEvent } from '../src/common/editor/midi-file-types.ts';
import { readMidiClip } from '../src/common/editor/midi-model.ts';
import { firstMidiClip, midiProject } from './helpers/midi-chronology-custody-fixtures.ts';
import { midiImportArchiveCustody } from './helpers/midi-import-archive-custody.ts';

const sampleRate = 48_000;
const endFrame = 96_000;
const melody = (channel = 3, pitches = [69, 72], extraEvents: readonly MidiFileEvent[] = []): MidiFileDocument => ({
	sampleRate, tempos: [], signatures: [], tracks: [{ name: 'Melody', durationFrames: endFrame,
		notes: pitches.map((pitch, index) => ({ id: String(index), pitch, channel, startFrame: 12_000 + index * 36_000,
			durationFrames: 24_000, velocity: 92 - index, releaseVelocity: 41 + index })),
		events: [{ frame: 0, status: 0xc0 | channel, data: [4] }, { frame: 6000, status: 0xb0 | channel, data: [7, 107] },
			{ frame: 60_000, status: 0xb0 | channel, data: [11, 99] }, { frame: 90_000, status: 0xd0 | channel, data: [54] },
			...extraEvents],
	}],
});
const noteFields = (document: MidiFileDocument): number[][] => document.tracks.flatMap(track => track.notes.map(note =>
	[note.pitch, note.startFrame, note.durationFrames, note.channel, note.velocity, note.releaseVelocity ?? 0]));

test('Allegro File Export preserves an editable octave transposition, timing, and performance controls', async context => {
	const fixture = await midiImportArchiveCustody(context);
	const input = '#offset 0\n#track 0 Melody\nT0 -tempor:120\nT0 V- -timesig_numr:4 -timesig_denr:4\nT0 V3 -programi:4\nT0.125 V3 -control7r:0.843\nT0.25 V3 K69 P69 U1.5 L92\n';
	await fixture.controller.actions.project.importFiles([new File([input], 'Melody.gro')]);
	async function deliver() {
		await fixture.controller.actions.midi.exportFile('allegro');
		const text = fixture.saved.at(-1)?.text;
		assert.ok(text);
		return { text, document: parseAllegroFile(text, { sampleRate }) };
	}
	const { document: original } = await deliver();
	const clip = firstMidiClip(fixture.controller.project);
	fixture.controller.actions.clip.setTimePitch(clip.id, { pitchCents: 1200 });
	const before = structuredClone(midiProject(fixture.controller.project));
	const sourceWrites = fixture.sourceWriteCount();
	const { text, document } = await deliver();
	assert.deepEqual(noteFields(original), [[69, 12_000, 72_000, 3, 92, 0]]);
	assert.deepEqual(noteFields(document), [[81, 12_000, 72_000, 3, 92, 0]]);
	assert.deepEqual(document.tracks.flatMap(track => track.events ?? []), original.tracks.flatMap(track => track.events ?? []));
	assert.deepEqual(document.tempos, original.tempos);
	assert.deepEqual(document.signatures, original.signatures);
	const report = fixture.controller.getSnapshot().deliveryReport;
	assert.ok(isDeliveryReport(report));
	assert.equal(report.counts.omitted, 0);
	assert.equal(report.items.find(item => item.code === 'MIDI_CLIP_PITCH_CONVERTED')?.data.semitones, 12);
	assert.deepEqual(fixture.controller.project, before);
	assert.equal(fixture.sourceWriteCount(), sourceWrites);
	await fixture.controller.actions.project.importFiles([new File([text], 'Transposed.gro')]);
	assert.ok(midiProject(fixture.controller.project).clips.some(clip => readMidiClip(clip)?.notes.some(note => note.pitch === 81)));
});

test('Allegro File Export still refuses authored MIDI release velocity on a transposable clip', async context => {
	const fixture = await midiImportArchiveCustody(context);
	await fixture.controller.actions.project.importFiles([new File([writeMidiFile(melody())], 'Melody.mid')]);
	fixture.controller.actions.clip.setTimePitch(firstMidiClip(fixture.controller.project).id, { pitchCents: 1200 });
	await assert.rejects(() => fixture.controller.actions.midi.exportFile('allegro'), /Allegro cannot preserve MIDI release velocity/u);
	assert.deepEqual(fixture.saved, []);
});

for (const semitones of [12, -3]) test(`MIDI File Export encodes a melodic ${semitones}-semitone clip pitch as note keys`, async context => {
	const fixture = await midiImportArchiveCustody(context);
	await fixture.controller.actions.project.importFiles([new File([writeMidiFile(melody())], 'Melody.mid')]);
	const clip = firstMidiClip(fixture.controller.project);
	async function deliver() {
		await fixture.controller.actions.midi.exportFile('midi');
		const bytes = fixture.saved.at(-1)?.bytes;
		assert.ok(bytes instanceof Uint8Array);
		return parseMidiFile(bytes, { sampleRate });
	}

	const baseline = await deliver();
	assert.deepEqual(noteFields(baseline), [[69, 12_000, 24_000, 3, 92, 41], [72, 48_000, 24_000, 3, 91, 42]]);
	fixture.controller.actions.clip.setTimePitch(clip.id, { pitchCents: semitones * 100 });
	const before = structuredClone(midiProject(fixture.controller.project));
	const sourceWrites = fixture.sourceWriteCount();
	const offered = await deliver();
	const expectation = noteFields(baseline).map(([pitch, ...rest]) => [pitch! + semitones, ...rest]);
	assert.deepEqual(noteFields(offered), expectation);
	assert.deepEqual(offered.tracks.map(({ notes: _notes, ...track }) => track), baseline.tracks.map(({ notes: _notes, ...track }) => track));
	assert.deepEqual(offered.tempos, baseline.tempos);
	assert.deepEqual(offered.signatures, baseline.signatures);

	const report: unknown = fixture.controller.getSnapshot().deliveryReport;
	assert.ok(isDeliveryReport(report));
	assert.equal(report.counts.omitted, 0);
	assert.equal(report.counts.converted, 1);
	const conversion = report.items.find(item => item.code === 'MIDI_CLIP_PITCH_CONVERTED');
	assert.ok(conversion);
	const track = before.tracks.find(track => track.type === 'audio' && Array.isArray(track.clipIds) && track.clipIds.includes(clip.id));
	assert.ok(track);
	assert.deepEqual(conversion.scope, { kind: 'clip', trackId: track.id, clipId: clip.id });
	assert.equal(conversion.data.semitones, semitones);
	assert.deepEqual(fixture.controller.project, before);
	assert.equal(fixture.sourceWriteCount(), sourceWrites);
});

const unsupported = [
	{ name: 'fractional pitch', shift: 140, input: melody() },
	{ name: 'drums', shift: 1200, input: melody(9) },
	{ name: 'ranges outside 0–127', shift: 1200, input: melody(3, [69, 120]) },
	{ name: 'key pressure', shift: 1200, input: melody(3, [69, 72], [{ frame: 16_000, status: 0xa3, data: [69, 53] }]) },
	{ name: 'pitch bend', shift: 1200, input: melody(3, [69, 72], [{ frame: 16_000, status: 0xe3, data: [0, 96] }]) },
	{ name: 'independent material on another MIDI track', shift: 1200,
		input: { ...melody(), tracks: [...melody().tracks, ...melody(4).tracks] } },
] as const;
for (const { name, shift, input } of unsupported) test(`MIDI File Export retains source keys and discloses clip pitch for ${name}`, async context => {
	const fixture = await midiImportArchiveCustody(context);
	await fixture.controller.actions.project.importFiles([new File([writeMidiFile(input)], 'Melody.mid')]);
	const clip = firstMidiClip(fixture.controller.project);
	fixture.controller.actions.clip.setTimePitch(clip.id, { pitchCents: shift });
	await fixture.controller.actions.midi.exportFile('midi');
	const bytes = fixture.saved.at(-1)?.bytes;
	assert.ok(bytes instanceof Uint8Array);
	assert.deepEqual(noteFields(parseMidiFile(bytes, { sampleRate })), noteFields(input));
	const report: unknown = fixture.controller.getSnapshot().deliveryReport;
	assert.ok(isDeliveryReport(report));
	assert.equal(report.counts.converted, 0);
	assert.equal(report.items.find(item => item.code === 'MIDI_CLIP_PITCH_OMITTED')?.data.pitchCents, shift);
});

test('MIDI File Export with channel mapping keeps a drum destination on its authored keys', async context => {
	const fixture = await midiImportArchiveCustody(context);
	await fixture.controller.actions.project.importFiles([new File([writeMidiFile(melody())], 'Melody.mid')]);
	const clip = firstMidiClip(fixture.controller.project);
	const track = midiProject(fixture.controller.project).tracks.find(track => track.type === 'audio' && Array.isArray(track.clipIds) && track.clipIds.includes(clip.id));
	assert.ok(track);
	fixture.controller.actions.clip.setTimePitch(clip.id, { pitchCents: 1200 });
	await fixture.controller.actions.midi.exportFile('midi', new Map([[track.id, 9]]));
	const bytes = fixture.saved.at(-1)?.bytes;
	assert.ok(bytes instanceof Uint8Array);
	assert.deepEqual(noteFields(parseMidiFile(bytes, { sampleRate })), [[69, 12_000, 24_000, 9, 92, 41], [72, 48_000, 24_000, 9, 91, 42]]);
	const report: unknown = fixture.controller.getSnapshot().deliveryReport;
	assert.ok(isDeliveryReport(report));
	assert.equal(report.counts.converted, 0);
	assert.equal(report.items.find(item => item.code === 'MIDI_CLIP_PITCH_OMITTED')?.data.pitchCents, 1200);
});
