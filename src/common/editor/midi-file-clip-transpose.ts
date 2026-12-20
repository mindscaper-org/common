/* SPDX-License-Identifier: AGPL-3.0-only */

import { readClipLoop } from './audio-clip-loop.ts';
import type { MidiFileDocument, MidiFileEvent } from './midi-file-types.ts';
import { readMidiClip, readMidiTrack } from './midi-model.ts';
import { resolveRuntimeClipProjection, type RuntimeClipProject, type RuntimePersistedClip } from './runtime-clip-projection.ts';

interface MidiTransposeProject extends RuntimeClipProject {
	readonly clips: readonly RuntimePersistedClip[];
	readonly tracks: readonly Readonly<Record<string, unknown>>[];
	readonly sources?: readonly Readonly<Record<string, unknown>>[];
}

export interface MidiFileClipTransposition {
	readonly clipId: string;
	readonly trackId: string;
	readonly title: string;
	readonly semitones: number;
}

const OSCILLATOR_INSTRUMENTS = new Set(['sine', 'triangle', 'square', 'sawtooth']);
const PERCUSSION_CHANNEL = 9;

/** Transfer musical pitch to one isolated melody after its timing and channels have been projected. */
export function transposeMidiFileClip(document: MidiFileDocument, project: MidiTransposeProject):
	{ readonly document: MidiFileDocument; readonly transposition?: MidiFileClipTransposition } {
	const unchanged = { document };
	const output = document.tracks[0];
	if (document.tracks.length !== 1 || !output?.notes.length) return unchanged;
	const owner = project.tracks.find(track => readMidiTrack(track));
	const instrument = readMidiTrack(owner)?.instrument;
	const clipIds = owner?.clipIds;
	if (!owner || typeof owner.id !== 'string' || typeof instrument !== 'string' || !OSCILLATOR_INSTRUMENTS.has(instrument)
		|| !Array.isArray(clipIds) || clipIds.length !== 1) return unchanged;
	const persisted = project.clips.find(clip => clip.id === clipIds[0]);
	if (!persisted || typeof persisted.id !== 'string' || typeof persisted.title !== 'string' || typeof persisted.pitchCents !== 'number'
		|| persisted.linkPitchAndTempo === true || persisted.preserveFormants === true || persisted.reversed === true || persisted.warpMap != null) return unchanged;
	const semitones = persisted.pitchCents / 100;
	if (!semitones || !Number.isSafeInteger(semitones)) return unchanged;

	const clip = resolveRuntimeClipProjection(project, persisted);
	const source = project.sources?.find(item => item.id === clip.sourceId);
	if (source?.sampleRate !== document.sampleRate || clip.sourceStartFrame !== 0 || clip.sourceDurationFrames !== source.frameCount
		|| clip.durationFrames !== clip.sourceDurationFrames || readClipLoop(clip)) return unchanged;

	const data = readMidiClip(persisted);
	const sourceChannel = data?.notes[0]?.channel;
	const outputChannel = output.notes[0]!.channel;
	if (!data || sourceChannel === undefined || sourceChannel === PERCUSSION_CHANNEL || outputChannel === PERCUSSION_CHANNEL
		|| data.notes.length !== output.notes.length
		|| data.notes.some(note => note.channel !== sourceChannel || note.midiPort || note.onsetStop)
		|| data.interchange?.events.some(event => !isMelodicEvent(event, sourceChannel))
		|| output.notes.some(note => note.channel !== outputChannel || note.midiPort || note.onsetStop
			|| !audibleMidiKey(note.pitch, document.sampleRate) || !audibleMidiKey(note.pitch + semitones, document.sampleRate))) return unchanged;

	return {
		document: { ...document, tracks: [{ ...output, notes: output.notes.map(note => ({ ...note, pitch: note.pitch + semitones })) }] },
		transposition: { clipId: persisted.id, trackId: owner.id, title: persisted.title, semitones },
	};
}

function isMelodicEvent(event: MidiFileEvent, channel: number): boolean {
	if (event.status === 0xff) {
		const type = event.metaType ?? 0;
		return (type >= 1 && type <= 9) || type === 0x20 || (type === 0x21 && event.data[0] === 0);
	}
	if ((event.status & 15) !== channel) return false;
	const type = event.status & 0xf0;
	return type === 0xc0 || type === 0xd0 || (type === 0xb0 && [7, 10, 11].includes(event.data[0]!));
}

function audibleMidiKey(key: number, sampleRate: number): boolean {
	return key >= 0 && key <= 127 && 440 * 2 ** ((key - 69) / 12) < sampleRate / 2;
}
