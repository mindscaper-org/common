/* SPDX-License-Identifier: AGPL-3.0-only */

import { peakCacheKey } from '../../../source-analysis-cache.ts';

interface SourceCache { delete(id: string): unknown }

export interface StagedAudioImportCleanup {
	readonly sourceBuffers: SourceCache;
	readonly sourcePeaks: SourceCache;
	readonly missingSourceIds: SourceCache;
	readonly store: {
		deleteSource(id: string): Promise<unknown>;
		deleteAnalysis?(key: string): Promise<unknown>;
	};
	retireSourceChunkProvider(id: string): PromiseLike<unknown> | unknown;
}

export async function discardStagedAudioImport(sourceIds: ReadonlySet<string>, dependencies: StagedAudioImportCleanup): Promise<unknown[]> {
	const failures: unknown[] = [];
	for (const id of sourceIds) {
		try { await dependencies.retireSourceChunkProvider(id); }
		catch (error) { failures.push(error); continue; }
		dependencies.sourceBuffers.delete(id);
		dependencies.sourcePeaks.delete(id);
		dependencies.missingSourceIds.delete(id);
		try { await dependencies.store.deleteAnalysis?.(peakCacheKey(id)); }
		catch (error) { failures.push(error); }
		try { await dependencies.store.deleteSource(id); }
		catch (error) { failures.push(error); }
	}
	return failures;
}
