/* SPDX-License-Identifier: AGPL-3.0-only */

import { createLocalizedError } from '../../../../i18n/presentation-message.ts';
import { PUNCH_INPUT_COPY } from '../../../../i18n/recording-copy.js';
import type { RecordingProject, RecordingTrack, RoutedRecordingEntry, RoutedRecordingSourceSession } from '../recording-transaction-types.ts';
import type { SoundActivatedRecordingCaptureSession } from './sound-activation/sound-activated-recording-capture-session.ts';

/** A punch replaces only the exact established set of tracks or is left unstarted. */
export function createPunchInputAdmission(project: RecordingProject, targets: readonly RecordingTrack[]) {
	return Object.freeze({
		assertAssignments(skippedTrackIds: readonly string[]): void {
			if (!skippedTrackIds.length) return;
			const missing = new Set(skippedTrackIds);
			const tracks = displayNames(project, targets.filter(track => missing.has(track.id)));
			throw tracks === null
				? createLocalizedError(Error, PUNCH_INPUT_COPY, 'punchInputAssignmentRequired')
				: createLocalizedError(Error, PUNCH_INPUT_COPY, 'punchInputAssignmentNamed', { tracks });
		},
		assertAvailable(sessions: readonly RoutedRecordingSourceSession[]): void {
			const available = new Set(sessions.filter(session => !session.disconnected && !session.failed)
				.flatMap(session => session.routes.map(({ track }) => track.id)));
			const missing = targets.filter(track => !available.has(track.id));
			if (!missing.length) return;
			const tracks = displayNames(project, missing);
			throw tracks === null
				? createLocalizedError(Error, PUNCH_INPUT_COPY, 'punchInputUnavailable')
				: createLocalizedError(Error, PUNCH_INPUT_COPY, 'punchInputUnavailableNamed', { tracks });
		},
	});
}

function displayNames(project: RecordingProject, tracks: readonly RecordingTrack[]): string | null {
	const nameOf = (track: RecordingTrack) => typeof track.name === 'string' ? track.name.trim() : '';
	const counts = new Map<string, number>();
	for (const track of project.tracks) {
		const name = nameOf(track);
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const names = tracks.map(nameOf);
	return names.length && names.every(name => name && counts.get(name) === 1) ? names.join(', ') : null;
}

export async function dropFailedRoutedRecordingSources(sessions: RoutedRecordingSourceSession[], entries: RoutedRecordingEntry[],
	soundActivation: Map<RoutedRecordingSourceSession, SoundActivatedRecordingCaptureSession>): Promise<void> {
	for (const session of [...sessions]) {
		if (!session.disconnected && !session.failed) continue;
		for (const remove of session.listeners) remove();
		await Promise.resolve(session.controller?.dispose?.({ stopTracks: false })).catch(() => undefined);
		for (const entry of session.entries) await entry.writer.abort().catch(() => undefined);
		soundActivation.get(session)?.cancel();
		soundActivation.delete(session);
		for (let index = entries.length - 1; index >= 0; index -= 1) {
			if (session.entries.includes(entries[index])) entries.splice(index, 1);
		}
		sessions.splice(sessions.indexOf(session), 1);
	}
}
