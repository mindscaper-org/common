/* SPDX-License-Identifier: AGPL-3.0-only */

import type { StorageRecord } from './media-records.ts';
import { isSafeIntegerInRange } from '../../foundation/safe-integer-range.ts';
import { compareNumbersAscending } from '../../foundation/number-order.ts';

const MAX_INLINE_OVERRIDE_INDICES = 4_096;

export function sourceOverrideIndices(indices: ReadonlySet<number>): readonly number[] | undefined {
	if (indices.size <= MAX_INLINE_OVERRIDE_INDICES) return [...indices].sort(compareNumbersAscending);
}

/** A legacy miss needs the indexed row count because its metadata has no position inventory. */
export function checkSourceOverridePosition(
	source: StorageRecord | undefined, index: number, present: boolean,
): number | undefined {
	if (!source || source.overrideChunkCount === undefined) return undefined;
	const count = Number(source.overrideChunkCount);
	const indices = source.overrideChunkIndices;
	if (!isSafeIntegerInRange(count, 0) || count > Number(source.chunkCount)) {
		throw new Error('A derived source has an invalid replacement chunk count.');
	}
	if (indices === undefined) return present ? undefined : count;
	if (!Array.isArray(indices) || indices.length !== count || count > MAX_INLINE_OVERRIDE_INDICES) {
		throw new Error('A derived source has an invalid replacement chunk inventory.');
	}
	const expected = containsIndex(indices, index, Number(source.chunkCount));
	if (expected !== present) {
		throw new Error(expected ? 'A derived source is missing stored replacement chunks.' : 'A derived source has extra stored replacement chunks.');
	}
	return undefined;
}

function containsIndex(indices: readonly unknown[], index: number, chunkCount: number): boolean {
	let low = 0;
	let high = indices.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		const candidate = indices[middle];
		if (typeof candidate !== 'number' || !isSafeIntegerInRange(candidate, 0) || candidate >= chunkCount) {
			throw new Error('A derived source has an invalid replacement chunk index.');
		}
		if (candidate === index) return true;
		if (candidate < index) low = middle + 1;
		else high = middle;
	}
	return false;
}
