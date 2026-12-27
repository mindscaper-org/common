/* SPDX-License-Identifier: AGPL-3.0-only */
import type { ProjectVisualSource, VideoVisual, VideoVisualRecord, VideoVisualRetirementOptions, VideoVisualSynchronizationOptions } from '../project-visual-types.ts';

export function videoVisualMediaIdentity(source: ProjectVisualSource): string {
	return JSON.stringify([source.storageKey || source.id, source.contentSha256 ?? null]);
}

export interface VideoVisualPreviewDemand {
	readonly source: ProjectVisualSource;
	readonly mediaIdentity: string;
	readonly previouslyPlayable: boolean;
	state: 'pending' | 'ready' | 'retry' | 'inactive';
}

/** Restore an activated visual when a new document changes its media. */
export function createVideoVisualMediaSynchronizer(
	getSources: () => readonly ProjectVisualSource[],
	records: ReadonlyMap<string, Readonly<VideoVisualRecord>>,
	demandBySource: ReadonlyMap<string, VideoVisualPreviewDemand>,
	revoke: (sourceId: string, expectedUrl?: string | null, options?: VideoVisualRetirementOptions) => Promise<boolean>,
	activate: (source: ProjectVisualSource) => Promise<Readonly<VideoVisual> | null>,
): (options?: VideoVisualSynchronizationOptions) => Promise<boolean> {
	return async ({ restoreHistory = false, onVisualChange } = {}) => {
		const operations = getSources().flatMap(source => {
			const demand = demandBySource.get(source.id);
			if (source.kind !== 'video' || !demand) return [];
			const identity = videoVisualMediaIdentity(source), record = records.get(source.id);
			const sameOriginal = demand.mediaIdentity === identity;
			if (sameOriginal && demand.state !== 'retry'
				&& (!restoreHistory || sameVideoVisualPreviewMetadata(demand.source, source))) return [];
			// Both calls begin synchronously against this activation. Retirement
			// removes the old record before yielding; activation captures its own
			// project/generation fence before any storage read can finish.
			const retired = revoke(source.id, record?.visual.mediaUrl, { retainDerivatives: record?.mediaIdentity === identity });
			const activated = activate(source).then(visual => ({ sourceId: source.id, visual }));
			return [retired.then(() => null), activated];
		});
		const outcomes = await Promise.allSettled(operations);
		const changed = outcomes.some(outcome => {
			if (outcome.status !== 'fulfilled' || !outcome.value?.visual) return false;
			const { sourceId, visual } = outcome.value;
			return records.get(sourceId)?.visual === visual;
		});
		if (changed) onVisualChange?.();
		const errors: unknown[] = outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason] : []);
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, 'Multiple video visual updates failed.');
		return changed;
	};
}

export function sameVideoVisualPreviewMetadata(previous: ProjectVisualSource | undefined, source: ProjectVisualSource): boolean {
	return samePersistedValue(previous?.timingAsset, source.timingAsset)
		&& samePersistedValue(previous?.proxyAttachment, source.proxyAttachment);
}

function samePersistedValue(left: unknown, right: unknown): boolean {
	return left === right || JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}
