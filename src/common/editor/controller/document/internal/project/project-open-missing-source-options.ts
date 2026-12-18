/* SPDX-License-Identifier: AGPL-3.0-only */

import type { MissingTimelineSourceOptions } from '../../project-visual-types.ts';

/** Editing can retain offline sources. Playback and delivery require their readable media. */
export const projectOpenMissingSourceOptions: MissingTimelineSourceOptions = Object.freeze({
	allowOfflineAudio: true,
	allowOfflineLinkedMedia: true,
});
