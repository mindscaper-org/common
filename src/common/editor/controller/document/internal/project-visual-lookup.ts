/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ProjectVisualClip, ProjectVisualProject, ProjectVisualSource, ProjectVisualTrack } from '../project-visual-types.ts';

type BinItemId = ProjectVisualClip['binItemId'];

interface BinItemVisuals {
	readonly itemClips: readonly ProjectVisualClip[];
	readonly videoClip: ProjectVisualClip | null;
}

export function readProjectBinClips(project: ProjectVisualProject | null): readonly ProjectVisualClip[] {
	const clips = project?.projectBin?.clips;
	return Array.isArray(clips) ? clips : Object.freeze([]);
}

/** Index only the inventories a visual query needs, preserving the first matching row. */
export function createProjectVisualLookup(project: ProjectVisualProject, source = createSourceLookup(project.sources)) {
	let clips: Map<string, ProjectVisualClip> | undefined;
	let trackByClip: Map<string, ProjectVisualTrack> | undefined;
	let binClips: readonly ProjectVisualClip[] | undefined;
	let binClipsById: Map<string, ProjectVisualClip> | undefined;
	let binItemsById: Map<BinItemId, BinItemVisuals> | undefined;
	const binInventory = () => binClips ??= readProjectBinClips(project);
	return {
		clip: (id: string) => (clips ??= indexById(project.clips)).get(id) ?? null,
		source,
		track: (id: string) => (trackByClip ??= indexTrackMembership(project.tracks)).get(id) ?? null,
		binClip: (id: string) => (binClipsById ??= indexById(binInventory())).get(id) ?? null,
		binItem: (id: BinItemId) => (binItemsById ??= indexBinItems(binInventory())).get(id),
	};
}

function createSourceLookup(sources: readonly ProjectVisualSource[]) {
	let byId: Map<string, ProjectVisualSource> | undefined;
	return (id: string) => (byId ??= indexById(sources)).get(id) ?? null;
}

function indexById<Item extends { readonly id: string }>(items: readonly Item[]): Map<string, Item> {
	const byId = new Map<string, Item>();
	for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
	return byId;
}

function indexTrackMembership(tracks: readonly ProjectVisualTrack[]): Map<string, ProjectVisualTrack> {
	const byClip = new Map<string, ProjectVisualTrack>();
	for (const track of tracks) {
		for (const id of track.clipIds ?? []) if (!byClip.has(id)) byClip.set(id, track);
	}
	return byClip;
}

function indexBinItems(clips: readonly ProjectVisualClip[]): Map<BinItemId, BinItemVisuals> {
	const byItem = new Map<BinItemId, { itemClips: ProjectVisualClip[]; videoClip: ProjectVisualClip | null }>();
	for (const clip of clips) {
		let item = byItem.get(clip.binItemId);
		if (!item) {
			item = { itemClips: [], videoClip: null };
			byItem.set(clip.binItemId, item);
		}
		item.itemClips.push(clip);
		if (!item.videoClip && clip.kind === 'video') item.videoClip = clip;
	}
	for (const item of byItem.values()) Object.freeze(item.itemClips);
	return byItem;
}
