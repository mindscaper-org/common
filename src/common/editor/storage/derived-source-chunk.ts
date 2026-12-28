/* SPDX-License-Identifier: AGPL-3.0-only */

import { normalizeChannels } from './media-records.ts';

export interface DerivedSourceChunkSnapshot {
	readonly index: unknown;
	readonly channels: Float32Array[];
}

export function snapshotDerivedSourceChunk(value: unknown): DerivedSourceChunkSnapshot {
	const input = value as Readonly<{ index?: unknown; channels?: unknown }> | null;
	return { index: input?.index, channels: normalizeChannels(input?.channels).map(channel => new Float32Array(channel)) };
}
