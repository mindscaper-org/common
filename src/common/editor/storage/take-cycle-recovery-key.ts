/* SPDX-License-Identifier: AGPL-3.0-only */
import { encodeProjectIdKey, projectString } from '../project-validation-primitives.ts';

export const TAKE_CYCLE_RECOVERY_KEY_PREFIX = 'take-cycle-recovery-envelope-v1:';

export function takeCycleRecoveryKey(projectId: string): string {
	return `${TAKE_CYCLE_RECOVERY_KEY_PREFIX}${encodeProjectIdKey(projectString(projectId, 'take cycle recovery projectId'))}`;
}
