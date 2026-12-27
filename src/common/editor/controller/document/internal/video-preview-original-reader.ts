/* SPDX-License-Identifier: AGPL-3.0-only */

import { isMissingMediaAssetError } from '../../../storage/media-asset-load-repository.ts';
import type { LinkedVideoPlaybackLease, ProjectVisualSource, ProjectVisualStore } from '../project-visual-types.ts';
import { readVideoVisualResource } from './video-visual-resource-read.ts';

interface OriginalPreviewMedia {
	readonly body: unknown;
	readonly owned: boolean;
	readonly linkedBinding: unknown;
}

/** Probe and playback share one lookup while the activation owns the ranged lease. */
export function createVideoPreviewOriginalReader(input: Readonly<{
	store: ProjectVisualStore;
	projectId: string | null;
	source: ProjectVisualSource;
	options: Readonly<{ signal?: AbortSignal }>;
	isCurrent(): boolean;
}>) {
	const { store, projectId, source, options, isCurrent } = input;
	let pending: Promise<OriginalPreviewMedia | null> | undefined;
	let lease: LinkedVideoPlaybackLease | null = null;
	const read = () => pending ??= readVideoVisualResource(load, isCurrent);
	return {
		read,
		async hasOriginal(): Promise<boolean> {
			try { return await read() !== null; }
			catch { return false; } // A verified proxy can cover an unreadable original.
		},
		takeLease(): LinkedVideoPlaybackLease | null {
			const held = lease;
			lease = null;
			return held;
		},
	};

	async function load(): Promise<OriginalPreviewMedia | null> {
		if (!isCurrent()) return null;
		let body: unknown;
		try { body = await store.loadMediaAsset(source.storageKey || source.id, options); }
		catch (error) { if (!isMissingMediaAssetError(error)) throw error; }
		if (!isCurrent()) return null;
		if (body) {
			if (!(body instanceof Blob)) throw new TypeError('Stored video media must be a Blob.');
			return { body, owned: true, linkedBinding: null };
		}
		if (!projectId) return null;
		if (store.leaseLinkedVideoOriginalPlayback) {
			lease = await store.leaseLinkedVideoOriginalPlayback(projectId, source, options);
			if (!isCurrent()) return null;
			if (lease) {
				if (typeof lease.mediaUrl !== 'string' || !lease.mediaUrl.trim()) {
					throw new TypeError('Linked video playback requires a media URL.');
				}
				return { body: null, owned: false, linkedBinding: lease.binding ?? null };
			}
		}
		if (!store.resolveLinkedVideoOriginal) return null;
		const linked = await store.resolveLinkedVideoOriginal(projectId, source, options);
		if (!isCurrent() || !linked?.blob) return null;
		if (!(linked.blob instanceof Blob)) throw new TypeError('Linked video media must be a Blob.');
		return { body: linked.blob, owned: false, linkedBinding: linked.binding ?? null };
	}
}
