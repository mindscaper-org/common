/* SPDX-License-Identifier: AGPL-3.0-only */

import { isNonEmptyString } from '../foundation/scalar-admission.ts';
export const MAXIMUM_PROJECT_ID_LENGTH = 256;

export function admittedProjectTransferId(value: unknown): string | null {
	return isNonEmptyString(value) && value.length <= MAXIMUM_PROJECT_ID_LENGTH
		? value
		: null;
}

export function asProjectTransferRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}
