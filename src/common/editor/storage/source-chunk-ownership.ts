/* SPDX-License-Identifier: AGPL-3.0-only */

import type { SourceChunkRecord } from './source-record-repository.ts';

export function matchesSourceChunkOwner(
	value: unknown, key: string, token: string, index: number,
): value is SourceChunkRecord {
	if (!value || typeof value !== 'object') return false;
	const record = value as Partial<SourceChunkRecord>;
	return record.key === key && record.sourceToken === token && record.index === index;
}
