/* SPDX-License-Identifier: AGPL-3.0-only */
import type { ProjectVisualSource, VideoVisual, VideoVisualRecord, VideoVisualRetirementOptions } from '../project-visual-types.ts';

export function videoVisualMediaIdentity(source: ProjectVisualSource): string {
	return JSON.stringify([source.storageKey || source.id, source.contentSha256 ?? null]);
}

/** Restore an activated visual when a new document changes its media. */
export function createVideoVisualMediaSynchronizer(
	getSources: () => readonly ProjectVisualSource[],
	records: ReadonlyMap<string, Readonly<VideoVisualRecord>>,
	knownMedia: ReadonlyMap<string, string>,
	previewSources: ReadonlyMap<string, ProjectVisualSource>,
	revoke: (sourceId: string, expectedUrl?: string | null, options?: VideoVisualRetirementOptions) => Promise<boolean>,
	activate: (source: ProjectVisualSource) => Promise<Readonly<VideoVisual> | null>,
): (options?: Readonly<{ restoreHistory?: boolean }>) => Promise<boolean> {
	return async ({ restoreHistory = false } = {}) => {
		const operations = getSources().filter(source => source.kind === 'video' && knownMedia.has(source.id))
			.flatMap(source => {
				const identity = videoVisualMediaIdentity(source), record = records.get(source.id);
				const sameOriginal = knownMedia.get(source.id) === identity;
				if (sameOriginal && (!restoreHistory || sameVideoVisualPreviewMetadata(previewSources.get(source.id), source))) return [];
				// Both calls begin synchronously against this activation. Retirement
				// removes the old record before yielding; activation captures its own
				// project/generation fence before any storage read can finish.
				const retired = revoke(source.id, record?.visual.mediaUrl, { retainDerivatives: sameOriginal });
				const activated = activate(source);
				return [Promise.all([retired, activated]).then(([, visual]) => Boolean(visual
					&& records.get(source.id)?.visual === visual))];
			});
		return (await Promise.all(operations)).some(Boolean);
	};
}

export function sameVideoVisualPreviewMetadata(previous: ProjectVisualSource | undefined, source: ProjectVisualSource): boolean {
	return samePersistedValue(previous?.timingAsset, source.timingAsset)
		&& samePersistedValue(previous?.proxyAttachment, source.proxyAttachment);
}

function samePersistedValue(left: unknown, right: unknown): boolean {
	return left === right || JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}
