/* SPDX-License-Identifier: AGPL-3.0-only */

export interface ProjectDocument {
	readonly id: string;
	readonly revision?: number;
	readonly updatedAt?: unknown;
	readonly [field: string]: unknown;
}
