/* SPDX-License-Identifier: AGPL-3.0-only */

import { MIDI_FILE_MAX_EVENTS } from './midi-file-types.ts';
import { normalizeMidiClipData, type MidiClipData, type MidiInstrument } from './midi-model.ts';
import { addRationals, compareRationals, multiplyRationals, roundRational } from './timeline-time.ts';
import type { TimelineInterchangeClip, TimelineInterchangeDocument, TimelineInterchangeMedia } from './timeline-interchange-types.ts';
import { splitTimelineMidiChannels } from './timeline-interchange-midi-channels.ts';
import { expandTimelineInterchangeMidiFiles } from './timeline-interchange-midi-files.ts';
import { readTimelineInterchangeMidiFile } from './timeline-interchange-midi-read.ts';

interface MidiImportOptions {
	readonly createStableId: (prefix: string) => string;
	readonly media?: ReadonlyMap<string, Readonly<Record<string, unknown>> | null>;
	readonly midiFiles?: ReadonlyMap<string, Uint8Array>;
	readonly midiSourceProblems?: ReadonlyMap<string, string>;
}

export interface TimelineInterchangeMidiSource {
	readonly sourceId: string;
	readonly frameCount: number;
	readonly sampleRate: number;
	readonly instrument: MidiInstrument;
	readonly data: MidiClipData;
}

/** Give each MIDI region its own immutable source: its placement owns the tempo projection. */
export function prepareTimelineInterchangeMidi(document: TimelineInterchangeDocument, options: MidiImportOptions, sampleRate: number) {
	const problems = new Map(options.midiSourceProblems);
	document = expandTimelineInterchangeMidiFiles(document, options.midiFiles, problems);
	const media = new Map(options.media);
	const references: TimelineInterchangeMedia[] = [];
	const resolved = new Set<string>();
	const offline = new Set<string>();
	const midiSources: TimelineInterchangeMidiSource[] = [];
	const declared = new Map(document.media.map(reference => [reference.id, reference.duration]));
	let availableEvents = MIDI_FILE_MAX_EVENTS;
	const decode = (clip: TimelineInterchangeClip): TimelineInterchangeClip => {
		let data = clip.midi;
		const bytes = options.midiFiles?.get(clip.mediaId), timing = clip.midiFileTiming;
		if (!data && bytes && timing) {
			const result = readTimelineInterchangeMidiFile(bytes, sampleRate, timing);
			if (result.kind === 'unavailable') {
				problems.set(clip.mediaId, result.reason);
				return clip;
			}
			data = result.parts[0]!.data;
		} else if (data && sampleRate !== document.sampleRate) {
			data = resampleMidiData(data, document.sampleRate, sampleRate);
		}
		return data ? { ...clip, midi: data } : clip;
	};
	const reserveEvents = (mediaId: string, count: number): boolean => {
		if (count > availableEvents) {
			problems.set(mediaId, 'The edit exceeds the remaining MIDI event limit for this session.');
			return false;
		}
		availableEvents -= count;
		return true;
	};
	const tracks = splitTimelineMidiChannels(document.tracks, decode, reserveEvents).map(track => ({ ...track, clips: track.clips.map(clip => {
		const data = clip.midi;
		if (!data) { offline.add(clip.mediaId); return clip; }
		resolved.add(clip.mediaId);
		const id = options.createStableId('source');
		const clipEnd = addRationals(clip.sourceStart, clip.duration), fileEnd = declared.get(clip.mediaId);
		const extent = multiplyRationals(fileEnd && compareRationals(fileEnd, clipEnd) > 0 ? fileEnd : clipEnd, sampleRate);
		let frameCount = Math.max(1, roundRational(extent.num, extent.den, 'enclosingEnd'));
		for (const note of data.notes) frameCount = Math.max(frameCount, note.startFrame + note.durationFrames);
		for (const event of data.interchange?.events ?? []) frameCount = Math.max(frameCount, event.frame + 1);
		midiSources.push({ sourceId: id, data, instrument: 'triangle', sampleRate, frameCount });
		media.set(id, { id, kind: 'audio', storageKey: id, name: clip.name, mimeType: 'audio/wav', sampleRate, frameCount, channelCount: 1 });
		references.push({ id, path: '', name: clip.name, kind: 'audio' });
		return { ...clip, mediaId: id, midi: data };
	}) }));
	return { document: { ...document, tracks, media: [...document.media.filter(item => !resolved.has(item.id) || offline.has(item.id)), ...references] },
		media, midiSources, problems };
}

function resampleMidiData(data: MidiClipData, sourceRate: number, sampleRate: number): MidiClipData {
	const frame = (value: number) => roundRational(BigInt(value) * BigInt(sampleRate), BigInt(sourceRate), 'point');
	return normalizeMidiClipData({ ...data, notes: data.notes.map(note => ({ ...note, startFrame: frame(note.startFrame),
		durationFrames: Math.max(1, frame(note.startFrame + note.durationFrames) - frame(note.startFrame)),
		...(note.onsetStop ? { onsetStop: { ...note.onsetStop, frame: frame(note.onsetStop.frame),
			...(note.onsetStop.kind === 'all-notes-off' ? { soundEndFrame: note.onsetStop.soundEndFrame === null ? null : frame(note.onsetStop.soundEndFrame) } : {}) } } : {}),
	})), ...(data.interchange ? { interchange: {
		events: data.interchange.events.map(event => ({ ...event, frame: frame(event.frame) })),
		tempos: data.interchange.tempos.map(event => ({ ...event, frame: frame(event.frame) })),
		signatures: data.interchange.signatures.map(event => ({ ...event, frame: frame(event.frame) })),
	} } : {}) });
}
