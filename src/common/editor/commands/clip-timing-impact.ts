/* SPDX-License-Identifier: AGPL-3.0-only */

import type { AudioEditorCommand } from './protocol.ts';
import { TEMPO_SIGNATURE_COMMAND_TYPES } from './tempo-signature.ts';

/** These closed handlers mutate document/strip/label state without writing clip timing. */
const TIMING_NEUTRAL = new Set<AudioEditorCommand['type']>([
	'project/rename', 'selection/set', 'track/update', 'master/update', 'midi/track-set',
	'track-folder/update', 'label/add', 'label/update', 'label/remove',
	...TEMPO_SIGNATURE_COMMAND_TYPES,
]);

/** New or mixed timing-changing command families keep the exact before/after comparison. */
export function commandCanChangeClipTiming(command: AudioEditorCommand): boolean {
	return !TIMING_NEUTRAL.has(command.type);
}
