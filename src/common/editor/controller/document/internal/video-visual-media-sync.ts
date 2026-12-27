/* SPDX-License-Identifier: AGPL-3.0-only */
import type { ProjectVisualSource, VideoVisual, VideoVisualRecord, VideoVisualRetirementOptions, VideoVisualSynchronizationOptions } from '../project-visual-types.ts';

export function videoVisualMediaIdentity(source: ProjectVisualSource): string {
	return JSON.stringify([source.storageKey || source.id, source.contentSha256 ?? null]);
}

export function videoVisualPreviewMetadataIdentity(source: ProjectVisualSource): string | undefined {
	const { timingAsset, proxyAttachment } = source;
	if (timingAsset == null && proxyAttachment == null) return undefined;
	return JSON.stringify([timingAsset ?? null, proxyAttachment ?? null]);
}

export interface VideoVisualPreviewDemand {
	readonly committedSource?: ProjectVisualSource;
	readonly mediaIdentity: string;
	readonly previewMetadataIdentity: string | undefined;
	previouslyPlayable: boolean;
	documentOwned: boolean;
	state: 'pending' | 'ready' | 'retry' | 'inactive' | 'removed';
}

interface SynchronizedVideoVisual {
	readonly sourceId: string;
	readonly visual: Readonly<VideoVisual> | null;
}

/** Restore an activated visual when a new document changes its media. */
export function createVideoVisualMediaSynchronizer(
	getSources: () => readonly (ProjectVisualSource | null)[],
	records: ReadonlyMap<string, Readonly<VideoVisualRecord>>,
	demandBySource: ReadonlyMap<string, VideoVisualPreviewDemand>,
	revoke: (sourceId: string, expectedUrl?: string | null, options?: VideoVisualRetirementOptions) => Promise<boolean>,
	activate: (source: ProjectVisualSource) => Promise<Readonly<VideoVisual> | null>,
): (options?: VideoVisualSynchronizationOptions) => Promise<boolean> {
	return async ({ restoreHistory = false, onVisualChange } = {}) => {
		if (!demandBySource.size) return false;
		const liveIds = new Set<string>();
		const operations = getSources().flatMap<Promise<SynchronizedVideoVisual | null>>(source => {
			if (source?.kind !== 'video') return [];
			const demand = demandBySource.get(source.id);
			if (!demand) return [];
			liveIds.add(source.id);
			demand.documentOwned = true;
			const identity = demand.committedSource === source ? demand.mediaIdentity : videoVisualMediaIdentity(source);
			const sameOriginal = demand.mediaIdentity === identity;
			if (sameOriginal && demand.state !== 'retry' && demand.state !== 'removed'
				&& (!restoreHistory || demand.previewMetadataIdentity === videoVisualPreviewMetadataIdentity(source))) return [];
			// Both calls begin synchronously against this activation. Retirement
			// removes the old record before yielding; activation captures its own
			// project/generation fence before any storage read can finish.
			const record = records.get(source.id);
			const retired = revoke(source.id, record?.visual.mediaUrl, { retainDerivatives: record?.mediaIdentity === identity });
			const activated = activate(source).then(visual => visual ? { sourceId: source.id, visual } : null);
			return [retired.then(() => null), activated];
		});
		for (const [sourceId, demand] of demandBySource) {
			if (!demand.documentOwned || demand.state === 'removed' || liveIds.has(sourceId)) continue;
			const retired = revoke(sourceId);
			demand.state = 'removed';
			operations.push(retired.then(removed => removed ? { sourceId, visual: null } : null));
		}
		const outcomes = await Promise.allSettled(operations);
		const changed = outcomes.some(outcome => {
			if (outcome.status !== 'fulfilled' || !outcome.value) return false;
			const { sourceId, visual } = outcome.value;
			return (records.get(sourceId)?.visual ?? null) === visual;
		});
		if (changed) onVisualChange?.();
		const errors: unknown[] = outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason] : []);
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, 'Multiple video visual updates failed.');
		return changed;
	};
}

export function captureVideoVisualSource(source: ProjectVisualSource) {
	return {
		id: source.id, kind: source.kind, mediaIdentity: videoVisualMediaIdentity(source),
		previewMetadataIdentity: videoVisualPreviewMetadataIdentity(source),
	};
}

/** A staged activation may keep running until its source enters the document. */
export function captureVideoVisualSourceFence(
	source: ProjectVisualSource,
	submitted: ReturnType<typeof captureVideoVisualSource>,
	previous: ProjectVisualSource | null,
	immutableGenerations: boolean | undefined,
): (live: ProjectVisualSource | null) => boolean {
	const expected = previous && previous !== source ? captureVideoVisualSource(previous) : submitted;
	return live => {
		if (!(immutableGenerations && previous === source) && !matchesSource(source, submitted)) return false;
		if (!live) return previous === null;
		return (immutableGenerations && live === previous) || (live === source && expected === submitted)
			|| matchesSource(live, expected);
	};
}

function matchesSource(source: ProjectVisualSource, snapshot: ReturnType<typeof captureVideoVisualSource>): boolean {
	return source.id === snapshot.id && source.kind === snapshot.kind
		&& videoVisualMediaIdentity(source) === snapshot.mediaIdentity
		&& videoVisualPreviewMetadataIdentity(source) === snapshot.previewMetadataIdentity;
}
