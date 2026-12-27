/* SPDX-License-Identifier: AGPL-3.0-only */

import { LinkedOriginalRegistryUnavailableError } from '../../../storage/linked-original-registry-unavailable.ts';
import type {
	SourceLifecycleBufferCache, SourceLifecycleProject, SourceLifecycleServiceRuntime, SourceLifecycleSource, SourceLifecycleStore,
} from './source-lifecycle-types.d.ts';

type OfflineSourcePorts<Metadata> = Pick<SourceLifecycleServiceRuntime,
	'activateVideoSource' | 'offlineLinkedSourceIds' | 'state'> & Readonly<{
	sourceBuffers: Pick<SourceLifecycleBufferCache<unknown>, 'delete'>;
	store: Pick<SourceLifecycleStore<unknown, Metadata>,
		'getLinkedAudioOriginalMetadata' | 'getSourceMetadata' | 'openSourceReadSession'>;
}>;

/** Retry the original admission for timeline sources whose registry was unavailable at open. */
export function createOfflineTimelineSourceRecovery<Metadata>(
	{ activateVideoSource, offlineLinkedSourceIds, sourceBuffers, state, store }: OfflineSourcePorts<Metadata>,
	registerStoredChunkProvider: (source: SourceLifecycleSource, metadata: Metadata | null | undefined) => unknown,
) {
	return async (
		project: SourceLifecycleProject, signal: AbortSignal, assertProject: () => void,
		sourceIds: ReadonlySet<string> = new Set(project.clips.map((clip) => clip.sourceId)),
	): Promise<boolean> => {
		if (!offlineLinkedSourceIds?.size) return false;
		const assertCurrent = () => {
			signal.throwIfAborted();
			assertProject();
		};
		let changed = false;
		for (const source of project.sources) {
			if (!offlineLinkedSourceIds.has(source.id) || !state.missingSourceIds.has(source.id)
				|| !sourceIds.has(source.id)) continue;
			assertCurrent();
			try {
				if (source.kind === 'video') {
					const visual = await activateVideoSource(source, { signal, verifyOriginal: true });
					assertCurrent();
					if (!visual) continue;
					if (typeof visual === 'object' && 'mediaKind' in visual && visual.mediaKind === 'proxy'
						&& (!('originalAvailable' in visual) || visual.originalAvailable !== true)) {
						changed = true;
						continue;
					}
				} else {
					const binding = await store.getLinkedAudioOriginalMetadata?.(project.id, source);
					if (!binding || !store.openSourceReadSession) continue;
					assertCurrent();
					const storageKey = source.storageKey || source.id;
					const metadata = await store.getSourceMetadata(storageKey);
					assertCurrent();
					const session = await store.openSourceReadSession(storageKey, { signal });
					if (!session) continue;
					await session.release();
					assertCurrent();
					if (!offlineLinkedSourceIds.has(source.id)) continue;
					if (!registerStoredChunkProvider(source, metadata)) continue;
					sourceBuffers.delete(source.id);
				}
			} catch (error) {
				assertCurrent();
				if (error instanceof LinkedOriginalRegistryUnavailableError) continue;
				throw error;
			}
			assertCurrent();
			offlineLinkedSourceIds.delete(source.id);
			state.missingSourceIds.delete(source.id);
			changed = true;
		}
		return changed;
	};
}
