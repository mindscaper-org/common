/* SPDX-License-Identifier: AGPL-3.0-only */

import { createSoundscaperProject } from '../../src/soundscaper/editor-project.ts';

export type LabeledJoinBoundaryCase = 'outside-sources' | 'outside-gain' | 'compatible' | 'inside-source' | 'point';

export function createLabeledJoinBoundaryProject(variant: LabeledJoinBoundaryCase = 'outside-sources') {
	const sameSource = variant === 'compatible' || variant === 'outside-gain';
	const outsideGain = variant === 'outside-gain' ? .5 : 1;
	const clips = [
		{ id: 'outside-left', sourceId: sameSource ? 'programme' : 'earlier', timelineStartFrame: 0, gain: outsideGain },
		{ id: 'first', sourceId: 'programme', timelineStartFrame: 4800, gain: 1 },
		{ id: 'second', sourceId: variant === 'inside-source' ? 'later' : 'programme', timelineStartFrame: 9600, gain: 1 },
		{ id: 'outside-right', sourceId: sameSource ? 'programme' : 'later', timelineStartFrame: 14_400, gain: outsideGain },
	].map(clip => ({ ...clip, title: clip.id, durationFrames: 4800, sourceDurationFrames: 4800,
		sourceStartFrame: clip.sourceId === 'programme' ? clip.timelineStartFrame : 0 }));
	return createSoundscaperProject({ id: `labeled-join-boundaries-${variant}`, sampleRate: 48_000,
		sources: [...new Set(clips.map(clip => clip.sourceId))].map(id => ({
			id, name: id, storageKey: id, sampleRate: 48_000, channelCount: 1, frameCount: 19_200,
		})),
		clips, tracks: [
			{ id: 'audio', name: 'Audio', clipIds: clips.map(clip => clip.id) },
			{ id: 'labels', name: 'Labels', type: 'label', labels: [
				{ id: 'target', title: 'Programme', startFrame: 4800, endFrame: 14_400 },
				...(variant === 'point' ? [{ id: 'point', title: 'Join at the first edge', startFrame: 4800, endFrame: 4800 }] : []),
			] },
		],
	});
}
