/* SPDX-License-Identifier: AGPL-3.0-only */

import { ARDOUR_TICKS_PER_QUARTER, createArdourTempoClock } from './ardour-tempo-clock.ts';
import { parseMidiFile } from './midi-file.ts';
import { midiFileImportTracks } from './midi-file-import-tracks.ts';
import type { MidiFileReadOptions } from './midi-file-types.ts';
import { normalizeMidiClipData, type MidiClipData } from './midi-model.ts';
import type { TimelineInterchangeClip } from './timeline-interchange-types.ts';

export interface InterchangeMidiPart {
	readonly name: string;
	readonly durationFrames: number;
	readonly data: MidiClipData;
}

type ReadMidiResult = { readonly kind: 'read'; readonly durationFrames: number; readonly parts: readonly InterchangeMidiPart[] }
	| { readonly kind: 'unavailable'; readonly reason: string };

export function readTimelineInterchangeMidiFile(bytes: Uint8Array, sampleRate: number,
	timing?: TimelineInterchangeClip['midiFileTiming']): ReadMidiResult {
	let options: MidiFileReadOptions = { sampleRate };
	if (timing) {
		const clock = createArdourTempoClock(timing.tempos);
		options = { sampleRate, mergeSessionTracks: true,
			tickToFrame: (tick, ppq) => clock.frameAt(timing.sourceTick + Math.round(tick * ARDOUR_TICKS_PER_QUARTER / ppq), sampleRate, timing.sourceTick) };
	}
	try {
		const file = parseMidiFile(bytes, options);
		const tracks = timing ? file.tracks : midiFileImportTracks(file);
		const parts = tracks.map(track => ({ name: track.name, durationFrames: track.durationFrames ?? 0,
			data: normalizeMidiClipData({ version: 1, notes: track.notes, interchange: { events: track.events ?? [],
				tempos: timing ? [] : file.tempos, signatures: timing ? [] : file.signatures } }) }));
		return { kind: 'read', durationFrames: Math.max(1, ...file.tracks.map(track => track.durationFrames ?? 0)), parts };
	} catch (error) {
		if (error instanceof RangeError || error instanceof SyntaxError) return { kind: 'unavailable', reason: error.message };
		throw error;
	}
}
