/* SPDX-License-Identifier: AGPL-3.0-only */

import type { PreparedPlaybackActivation } from '../../../source/playback-project-service.ts';

export type HoldPlaybackActivationPreparation = (preparation: PreparedPlaybackActivation | void) => void;

export async function withPlaybackActivationPreparation(
	activate: (hold: HoldPlaybackActivationPreparation) => Promise<void>,
): Promise<void> {
	const held: { preparation?: PreparedPlaybackActivation | void } = {};
	try {
		await activate((prepared) => { held.preparation = prepared; });
	} finally {
		held.preparation?.release();
	}
}
