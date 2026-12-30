/* SPDX-License-Identifier: AGPL-3.0-only */

/** Preserve the immediate message of an error or stringify another thrown value. */
export function thrownValueMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
