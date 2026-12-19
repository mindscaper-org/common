/* SPDX-License-Identifier: AGPL-3.0-only */

import type { MidiAudioRenderer } from './midi-demand-source.ts';

/** Stateful synths share one event cursor, even when a caller queues several reads. */
export function serializeMidiRenderer(renderer: MidiAudioRenderer): MidiAudioRenderer {
	let pending: Promise<unknown> = Promise.resolve();
	let closing: Promise<void> | undefined;
	return {
		channelCount: renderer.channelCount,
		render(start, frames) {
			if (closing) return Promise.reject(new Error('MIDI instrument renderer is closed.'));
			const work = pending.then(() => renderer.render(start, frames));
			pending = work.catch(() => undefined);
			return work;
		},
		close() {
			closing ??= pending.then(() => renderer.close());
			return closing;
		},
	};
}
