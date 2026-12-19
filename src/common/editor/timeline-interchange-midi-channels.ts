/* SPDX-License-Identifier: AGPL-3.0-only */
import { midiScoreChannels, splitMidiTrackChannels } from './midi-track-channels.ts';
import type { TimelineInterchangeClip, TimelineInterchangeTrack } from './timeline-interchange-types.ts';

/** Decode and admit one clip at a time before keeping its synthesized lanes. */
export function splitTimelineMidiChannels(tracks: readonly TimelineInterchangeTrack[],
	decode: (clip: TimelineInterchangeClip) => TimelineInterchangeClip,
	reserveEvents: (mediaId: string, count: number) => boolean): TimelineInterchangeTrack[] {
	return tracks.flatMap(track => {
		const channels = new Map<number, TimelineInterchangeClip[]>();
		const originalOrder: TimelineInterchangeClip[] = [];
		const other: TimelineInterchangeClip[] = [];
		for (const authored of track.clips) {
			const clip = decode(authored);
			const data = clip.midi;
			if (!data) {
				originalOrder.push(clip);
				other.push(clip);
				continue;
			}
			const parts = splitMidiTrackChannels({ name: clip.name, notes: data.notes, events: data.interchange?.events });
			const eventCount = parts.reduce((total, part) => total + part.notes.length + (part.events?.length ?? 0), 0);
			if (!reserveEvents(clip.mediaId, eventCount)) {
				const offline = { ...authored, midi: undefined };
				originalOrder.push(offline);
				other.push(offline);
				continue;
			}
			originalOrder.push(clip);
			// Empty MIDI regions and their device setup belong to the primary lane.
			if (!midiScoreChannels(data.notes, data.interchange?.events).length) { other.push(clip); continue; }
			for (const part of parts) {
				const clips = channels.get(part.channel) ?? [];
				clips.push(parts.length === 1 ? clip : { ...clip, id: `${clip.id}:channel-${part.channel}`, midi: {
					...data, notes: part.notes, ...(data.interchange ? { interchange: { ...data.interchange, events: part.events ?? [] } } : {}),
				} });
				channels.set(part.channel, clips);
			}
		}
		if (channels.size < 2) return [{ ...track, clips: originalOrder }];
		return [...channels].map(([channel, clips], index) => ({ ...track,
			id: index === 0 ? track.id : `${track.id}:channel-${channel}`,
			name: `${track.name} (Ch ${channel + 1})`, clips: index === 0 ? [...clips, ...other] : clips,
		}));
	});
}
