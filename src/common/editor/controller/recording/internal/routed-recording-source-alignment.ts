/* SPDX-License-Identifier: AGPL-3.0-only */

import type { RoutedRecordingSourceSession } from '../recording-transaction-types.ts';
import { RecordingOffsetOutsideSelectionError, recordingSourceAlignment } from './recording-source-alignment.ts';

interface RoutedRecordingAlignmentOptions {
	readonly sessions: readonly RoutedRecordingSourceSession[];
	readonly placement: Omit<Parameters<typeof recordingSourceAlignment>[0], 'automaticLatencySeconds' | 'manualOffsetMs'>;
	readonly playbackLatencySeconds: number;
	readonly offsets: Readonly<Record<string, number>>;
	readonly defaultOffsetMs: number;
	readonly allowPartial: boolean;
}

export function countRoutedRecordingChannels(sessions: readonly RoutedRecordingSourceSession[]): number {
	return sessions.reduce((total, { routes }) => (
		total + routes.reduce((sum, { route }) => sum + route.channelCount, 0)
	), 0);
}

/** Admit sources before reserving storage or opening writers for the take. */
export function prepareRoutedRecordingAlignments(options: RoutedRecordingAlignmentOptions) {
	const alignments: Array<Readonly<{
		session: RoutedRecordingSourceSession;
		alignment: ReturnType<typeof recordingSourceAlignment>;
	}>> = [];
	const skippedTrackIds: string[] = [];
	let firstOffsetError: RecordingOffsetOutsideSelectionError | undefined;
	for (const session of options.sessions) {
		if (session.disconnected) continue;
		const settings = session.inputTrack?.getSettings?.();
		try {
			const alignment = recordingSourceAlignment({
				...options.placement,
				automaticLatencySeconds: options.playbackLatencySeconds + (Number(settings?.latency) || 0),
				manualOffsetMs: options.offsets[session.sourceKey] ?? options.defaultOffsetMs,
			});
			alignments.push({ session, alignment });
		} catch (error) {
			if (!options.allowPartial || !(error instanceof RecordingOffsetOutsideSelectionError)) throw error;
			firstOffsetError ??= error;
			session.failed = true;
			for (const { track } of session.routes) skippedTrackIds.push(track.id);
		}
	}
	if (!alignments.length && firstOffsetError) throw firstOffsetError;
	return { alignments, skippedTrackIds };
}
