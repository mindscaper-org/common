/* SPDX-License-Identifier: AGPL-3.0-only */

import type { Audacity41NativeStep } from './audacity-41-macro-step.ts';

/** Native menu commands with equivalent Soundscaper actions and no wire parameters. */
const ACTIONS = new Map<string, string>([
	['playback/toggle-play-pause', 'transport.playPause'],
	['playback/toggle-play-stop-and-set-cursor', 'transport.playStopSelect'],
	['playback/play-selection', 'transport.playSelection'],
	['playback/stop', 'transport.stop'],
	['playback/rewind-start', 'transport.jumpStart'],
	['playback/rewind-end', 'transport.jumpEnd'],
	['playback/toggle-loop-region', 'transport.toggleLoop'],
	['playback/clear-loop-region', 'transport.clearLoop'],
	['playback/set-loop-region-to-selection', 'transport.loopToSelection'],
	['playback/set-selection-to-loop', 'transport.selectionToLoop'],
	['playback/set-loop-region-in-out', 'transport.setLoopInOut'],
	['projectscene/toggle-vertical-rulers', 'timeline.toggleVerticalRulers'],
	['projectscene/toggle-rms-in-waveform', 'timeline.toggleRms'],
	['projectscene/toggle-pinned-play-head', 'timeline.togglePinnedPlayhead'],
	['projectscene/toggle-playback-on-ruler-click', 'timeline.toggleRulerPlayback'],
	['projectscene/zoom-in', 'timeline.zoomIn'],
	['projectscene/zoom-out', 'timeline.zoomOut'],
	['projectscene/increase-all-track-heights', 'track.increaseAllHeights'],
	['projectscene/decrease-all-track-heights', 'track.decreaseAllHeights'],
]);

export function audacity41EditorAction(step: Audacity41NativeStep): string | null {
	const prefix = 'command://';
	return 'command' in step && step.command.startsWith(prefix) && Object.keys(step.params).length === 0
		? ACTIONS.get(step.command.slice(prefix.length)) ?? null : null;
}
