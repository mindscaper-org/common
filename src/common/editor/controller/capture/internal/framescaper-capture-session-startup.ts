/* SPDX-License-Identifier: AGPL-3.0-only */

import { createCaptureRuntimeAvailability, type CaptureRuntimeAvailability } from '../../../framescaper-capture-domain.ts';
import type { FramescaperCaptureDurableSession, FramescaperCaptureSessionServiceOptions } from '../framescaper-capture-session-types.ts';
import { findFramescaperCaptureRecovery } from './framescaper-capture-recovery-admission.ts';

type StartupOptions<Stream, Track> = Pick<FramescaperCaptureSessionServiceOptions<Stream, Track>,
	'enabled' | 'embedded' | 'sourcePort' | 'completeRuntimeProbe' | 'durable' | 'recoveryProjectIds' | 'prepareRecoveryOrigin'>;

export async function readFramescaperCaptureStartup<Stream, Track>(
	options: StartupOptions<Stream, Track>,
	getProjectId: () => string | null,
	signal: AbortSignal,
): Promise<Readonly<{ availability: CaptureRuntimeAvailability; recovery: FramescaperCaptureDurableSession | null }> | null> {
	try {
		signal.throwIfAborted();
		const probed = options.enabled
			? await options.sourcePort.probe({ signal, embedded: options.embedded })
			: createCaptureRuntimeAvailability({ status: 'unavailable', reason: 'unsupported-platform', detail: null });
		signal.throwIfAborted();
		const availability = createCaptureRuntimeAvailability(await options.completeRuntimeProbe?.(probed) ?? probed);
		signal.throwIfAborted();
		const recovery = await findFramescaperCaptureRecovery(options.durable, getProjectId(), options.recoveryProjectIds, signal);
		signal.throwIfAborted();
		if (recovery) await options.prepareRecoveryOrigin?.(recovery.projectFence.projectId, signal);
		signal.throwIfAborted();
		return Object.freeze({ availability, recovery });
	} catch (error) {
		if (signal.aborted) return null;
		throw error;
	}
}
