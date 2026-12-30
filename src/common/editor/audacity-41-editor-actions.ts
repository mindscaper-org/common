/* SPDX-License-Identifier: AGPL-3.0-only */

import type { Audacity41NativeStep } from './audacity-41-macro-step.ts';
import { AUDIOCOM_AUDIO_ID, AUDIOCOM_PROJECT_ID, AUDIOCOM_SNAPSHOT_ID } from './audiocom-resource-ids.ts';
import { isSafeIntegerInRange } from '../foundation/safe-integer-range.ts';
import { isFiniteNumber } from '../foundation/scalar-admission.ts';

/** Native menu commands with equivalent Soundscaper actions and no wire parameters. */
const ACTIONS = new Map<string, string>([
	['project/new', 'project.create'],
	['project/save', 'project.saveFile'],
	['project/close', 'project.close'],
	['trackedit/undo', 'edit.undo'],
	['trackedit/redo', 'edit.redo'],
	['playback/toggle-play-pause', 'transport.playPause'],
	['playback/toggle-play-stop', 'transport.playStop'],
	['playback/toggle-play-stop-and-set-cursor', 'transport.playStopSelect'],
	['playback/play-selection', 'transport.playSelection'],
	['playback/play-from-start', 'transport.playFromStart'],
	['playback/pause', 'transport.pause'],
	['playback/stop', 'transport.stop'],
	['playback/rewind-start', 'transport.jumpStart'],
	['playback/rewind-end', 'transport.jumpEnd'],
	['playback/toggle-loop-region', 'transport.toggleLoop'],
	['playback/clear-loop-region', 'transport.clearLoop'],
	['playback/set-loop-region-to-selection', 'transport.loopToSelection'],
	['playback/set-selection-to-loop', 'transport.selectionToLoop'],
	['playback/set-loop-region-in-out', 'transport.setLoopInOut'],
	['playback/toggle-selection-follows-loop-region', 'transport.toggleSelectionFollowsLoop'],
	['playback/rescan-devices', 'audioDevices.refresh'],
	['playback/mute-all-tracks', 'track.muteAll'],
	['playback/unmute-all-tracks', 'track.unmuteAll'],
	['record/start', 'recording.start'],
	['record/on-new-track', 'recording.startNewTrack'],
	['record/pause', 'recording.pause'],
	['record/stop', 'recording.stop'],
	['trackedit/zero-cross', 'timeline.zeroCross'],
	['trackedit/select-next-clip', 'timeline.selectNextClip'],
	['trackedit/select-previous-clip', 'timeline.selectPreviousClip'],
	['trackedit/select-track-start-to-cursor', 'timeline.selectTrackStartToCursor'],
	['trackedit/select-cursor-to-track-end', 'timeline.selectCursorToTrackEnd'],
	['trackedit/select-track-start-to-end', 'timeline.selectTrackStartToEnd'],
	['trackedit/global-view-spectrogram', 'workspace.view.toggleGlobalSpectrogram'],
	['projectscene/minutes-seconds-ruler', 'workspace.timeline.setSecondsRuler'],
	['projectscene/beats-measures-ruler', 'workspace.timeline.setMusicalRuler'],
	['projectscene/toggle-clipping-in-waveform', 'workspace.view.toggleClipping'],
	['projectscene/toggle-clip-gain-automation', 'workspace.tools.toggleAutomationTool'],
	['projectscene/cursor-to-selection-start', 'timeline.skipToSelectionStart'],
	['projectscene/cursor-to-selection-end', 'timeline.skipToSelectionEnd'],
	['projectscene/selection-extend-left', 'timeline.extendSelectionLeft'],
	['projectscene/selection-extend-right', 'timeline.extendSelectionRight'],
	['projectscene/selection-contract-left', 'timeline.contractSelectionLeft'],
	['projectscene/selection-contract-right', 'timeline.contractSelectionRight'],
	['projectscene/toggle-vertical-rulers', 'timeline.toggleVerticalRulers'],
	['projectscene/toggle-rms-in-waveform', 'timeline.toggleRms'],
	['projectscene/toggle-pinned-play-head', 'timeline.togglePinnedPlayhead'],
	['projectscene/toggle-playback-on-ruler-click', 'timeline.toggleRulerPlayback'],
	['projectscene/zoom-in', 'timeline.zoomIn'],
	['projectscene/zoom-out', 'timeline.zoomOut'],
	['projectscene/zoom-default', 'workspace.timeline.zoomDefault'],
	['projectscene/zoom-to-selection', 'workspace.timeline.zoomSelection'],
	['projectscene/zoom-to-fit-project', 'timeline.zoomFit'],
	['projectscene/zoom-toggle', 'workspace.timeline.zoomToggle'],
	['projectscene/center-view-on-playhead', 'workspace.timeline.centerOnPlayhead'],
	['projectscene/timeline-page-left', 'workspace.timeline.pageLeft'],
	['projectscene/timeline-page-right', 'workspace.timeline.pageRight'],
	['projectscene/play-position-decrease', 'workspace.timeline.nudgePlayheadLeft'],
	['projectscene/play-position-increase', 'workspace.timeline.nudgePlayheadRight'],
	['projectscene/increase-all-track-heights', 'track.increaseAllHeights'],
	['projectscene/decrease-all-track-heights', 'track.decreaseAllHeights'],
	['projectscene/fit-all-tracks-to-height', 'timeline.fitHeight'],
]);

const TRACK_CHANGES = new Map<string, Readonly<Record<string, string | number | boolean>>>([
	['playback/mute-selected-tracks', { mute: true }],
	['playback/unmute-selected-tracks', { mute: false }],
	['playback/solo-selected-tracks', { solo: true }],
	['playback/unsolo-selected-tracks', { solo: false }],
	['playback/pan-selected-tracks-left', { pan: -1 }],
	['playback/pan-selected-tracks-center', { pan: 0 }],
	['playback/pan-selected-tracks-right', { pan: 1 }],
]);

export type Audacity41EditorAction =
	| Readonly<{ kind: 'action'; path: string; args: readonly unknown[]; cancellable?: true }>
	| Readonly<{ kind: 'select-time'; start: number; end: number }>
	| Readonly<{ kind: 'select-track'; index: number }>
	| Readonly<{ kind: 'edit-tracks'; changes: Readonly<Record<string, string | number | boolean>>; audioOnly: boolean }>
	| Readonly<{ kind: 'project-file'; mode: 'open' | 'import'; file: string }>
	| Readonly<{ kind: 'seek'; seconds: number; play: boolean }>;

export function audacity41EditorAction(step: Audacity41NativeStep): Audacity41EditorAction | null {
	const prefix = 'command://';
	if (!('command' in step) || !step.command.startsWith(prefix)) return null;
	const name = step.command.slice(prefix.length);
	const params = step.params;
	const keys = Object.keys(params);
	if (!keys.length) {
		const path = ACTIONS.get(name);
		if (path) return { kind: 'action', path, args: [] };
		const changes = TRACK_CHANGES.get(name);
		return changes ? { kind: 'edit-tracks', changes, audioOnly: true } : null;
	}
	switch (name) {
		case 'project/open-cloud': {
			const { projectId, snapshotId } = params;
			return typeof projectId === 'string' && (AUDIOCOM_PROJECT_ID.test(projectId) || AUDIOCOM_SNAPSHOT_ID.test(projectId))
				&& keys.every(key => key === 'projectId' || key === 'snapshotId')
				&& (snapshotId === undefined || snapshotId === '' || typeof snapshotId === 'string' && AUDIOCOM_SNAPSHOT_ID.test(snapshotId))
				? { kind: 'action', path: 'cloudProject.openCloudProject', args: [projectId, snapshotId || null], cancellable: true } : null;
		}
		case 'project/open-cloud-audio-file': {
			const { audioId } = params;
			return keys.length === 1 && typeof audioId === 'string' && (AUDIOCOM_AUDIO_ID.test(audioId) || AUDIOCOM_SNAPSHOT_ID.test(audioId))
				? { kind: 'action', path: 'cloudProject.openCloudAudio', args: [audioId], cancellable: true } : null;
		}
		case 'project/open-file':
		case 'project/import-file': {
			const { file } = params;
			return keys.length === 1 && typeof file === 'string' && file.length <= 4096 && /[^/\\\s]$/u.test(file) && !file.includes('\0')
				? { kind: 'project-file', mode: name === 'project/open-file' ? 'open' : 'import', file } : null;
		}
		case 'playback/change-input-channels': {
			const count = params['input-channels_index'];
			return keys.length === 1 && (count === 1 || count === 2)
				? { kind: 'action', path: 'audioDevices.setPreferredInputChannelCount', args: [count] } : null;
		}
		case 'playback/set-selected-tracks-pan':
			return keys.length === 1 && boundedNumber(params.pan, -100, 100)
				? { kind: 'edit-tracks', changes: { pan: params.pan / 100 }, audioOnly: true } : null;
		case 'playback/set-selected-tracks-volume':
			return keys.length === 1 && boundedNumber(params.volume, -60, 12)
				? { kind: 'edit-tracks', changes: { gain: params.volume === -60 ? 0 : 10 ** (params.volume / 20) }, audioOnly: true } : null;
		case 'trackedit/rename-selected-tracks':
			return keys.length === 1 && typeof params.title === 'string' && params.title.trim() && params.title.length <= 1024
				? { kind: 'edit-tracks', changes: { name: params.title }, audioOnly: false } : null;
		case 'trackedit/label-add-with-text':
			return keys.length === 1 && typeof params.title === 'string' && params.title.length <= 1024
				? { kind: 'action', path: 'labels.add', args: [null, { title: params.title }] } : null;
		case 'playback/seek': {
			const { seekTime, triggerPlay } = params;
			return keys.length === 2 && validSeconds(seekTime) && typeof triggerPlay === 'boolean'
				? { kind: 'seek', seconds: seekTime, play: triggerPlay } : null;
		}
		case 'trackedit/set-selection': {
			const { start, end } = params;
			return keys.length === 2 && validSeconds(start) && validSeconds(end) && end >= start
				? { kind: 'select-time', start, end } : null;
		}
		case 'trackedit/select-track': {
			const { trackIndex } = params;
			return keys.length === 1 && typeof trackIndex === 'number' && isSafeIntegerInRange(trackIndex, 0)
				? { kind: 'select-track', index: trackIndex } : null;
		}
		default: return null;
	}
}

function validSeconds(value: unknown): value is number {
	return isFiniteNumber(value) && value >= 0;
}

function boundedNumber(value: unknown, min: number, max: number): value is number {
	return typeof value === 'number' && value >= min && value <= max;
}
