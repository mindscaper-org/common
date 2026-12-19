/* SPDX-License-Identifier: AGPL-3.0-only */

import { createAddLabelTrackCommand, createAddTimelineAnnotationCommand } from './commands/factories.ts';
import type { AudioEditorCommand } from './commands/protocol.ts';
import type { AudioEditorCueSheet, CueImportDestination } from './cue-import.ts';
import { AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS } from './timeline-annotation.ts';

export function prepareCueAnnotations(
	parsed: AudioEditorCueSheet,
	destination: CueImportDestination,
	project: Readonly<{ primarySequenceId: string; timelineAnnotations: readonly unknown[] }>,
	trackName: string,
	createId: (prefix: string) => string,
): Readonly<{ commands: readonly AudioEditorCommand[]; trackId?: string }> {
	if (destination === 'labels') {
		const labels = parsed.cues.map(cue => ({
			id: createId('label'), title: cue.title, startFrame: cue.positionFrame, endFrame: cue.positionFrame, color: 'auto',
		}));
		const trackId = createId('label-track');
		return { trackId, commands: [createAddLabelTrackCommand({ id: trackId, name: trackName, labels })] };
	}
	if (!project.primarySequenceId || !Array.isArray(project.timelineAnnotations)) {
		throw new Error('This project does not support timeline markers.');
	}
	if (project.timelineAnnotations.length + parsed.cues.length > AUDIO_EDITOR_TIMELINE_ANNOTATION_LIMITS.maximumAnnotations) {
		throw new RangeError('The CUE sheet exceeds the remaining timeline marker capacity.');
	}
	return { commands: parsed.cues.map(cue => createAddTimelineAnnotationCommand({
		id: createId('annotation'), sequenceId: project.primarySequenceId, name: cue.title, color: 'auto',
		batchId: null, opaqueExtensions: {}, kind: 'marker', anchor: 'sample', positionFrame: cue.positionFrame,
	})) };
}
