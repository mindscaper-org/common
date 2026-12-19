/* SPDX-License-Identifier: AGPL-3.0-only */
import { chaseMidiAudioEvents, firstMidiAudioEventAtOrAfter, midiAudioEvents } from './midi-audio-events.ts';
import { serializeMidiRenderer } from './midi-renderer-queue.ts';
import type { MidiClipData } from '../midi-model.ts';
import type { MidiAudioRenderer } from './midi-demand-source.ts';

export interface MidiLibrarySynth {
	render(channels: Float32Array<ArrayBuffer>[]): void;
	send(bytes: readonly number[]): void;
	close(): void;
}

/** Keep controller ordering and sample-offset note dispatch identical for every library backend. */
export async function openMidiLibraryRenderer(data: MidiClipData, open: () => Promise<MidiLibrarySynth>, initialFrame = 0): Promise<MidiAudioRenderer> {
	const events = midiAudioEvents(data);
	const cursorAtStart = firstMidiAudioEventAtOrAfter(events, initialFrame);
	const chased = initialFrame ? chaseMidiAudioEvents(events, initialFrame) : [];
	async function prepareSynth(reopening = false): Promise<MidiLibrarySynth> {
		let next: MidiLibrarySynth;
		try { next = await open(); }
		catch (error) {
			if (!reopening) throw error;
			next = await open();
		}
		try { for (const event of chased) next.send(event.data); }
		catch (error) { closeFailedSynth(next, error); }
		return next;
	}

	let synth: MidiLibrarySynth | null = await prepareSynth();
	let position = initialFrame, cursor = cursorAtStart;
	let discard: Float32Array<ArrayBuffer>[] | undefined;
	const closeSynth = (): void => {
		const previous = synth;
		synth = null;
		previous?.close();
	};
	const process = (active: MidiLibrarySynth, frames: number, output: Float32Array<ArrayBuffer>[]): void => {
		const end = position + frames;
		while (position < end) {
			while (cursor < events.length && events[cursor]!.frame <= position) active.send(events[cursor++]!.data);
			const next = Math.min(end, events[cursor]?.frame ?? end);
			if (next > position) {
				const start = frames - (end - position);
				const count = next - position;
				active.render(start === 0 && count === output[0]!.length
					? [output[0]!, output[1]!]
					: output.map(plane => plane.subarray(start, start + count)));
				position = next;
			}
		}
	};
	async function renderWindow(start: number, frames: number): Promise<Float32Array<ArrayBuffer>[]> {
		if (start < initialFrame) throw new RangeError('MIDI read precedes its playback origin.');
		if (start < position) closeSynth();
		if (!synth) {
			synth = await prepareSynth(true);
			position = initialFrame;
			cursor = cursorAtStart;
		}
		const active = synth;
		try {
			while (position < start) {
				const count = Math.min(1024, start - position);
				discard ??= [new Float32Array(1024), new Float32Array(1024)];
				for (const plane of discard) plane.fill(0, 0, count);
				process(active, count, discard);
			}
			const output = [new Float32Array(frames), new Float32Array(frames)];
			process(active, frames, output);
			return output;
		} catch (error) {
			synth = null;
			closeFailedSynth(active, error);
		}
	}
	return serializeMidiRenderer({
		channelCount: 2,
		render: renderWindow,
		close: async () => { closeSynth(); },
	});
}

function closeFailedSynth(synth: MidiLibrarySynth, failure: unknown): never {
	try { synth.close(); }
	catch (error) {
		throw new AggregateError([failure, error], 'Failed to close the MIDI synthesizer.', { cause: error });
	}
	throw failure;
}
