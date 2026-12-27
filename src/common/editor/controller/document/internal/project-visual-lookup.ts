/* SPDX-License-Identifier: AGPL-3.0-only */

import type { ProjectVisualClip, ProjectVisualProject, ProjectVisualSource, ProjectVisualTrack } from '../project-visual-types.ts';

/** Index only the inventories a visual query needs, preserving the first matching row. */
export function createProjectVisualLookup(project: ProjectVisualProject) {
	let clips: Map<string, ProjectVisualClip> | undefined;
	let sources: Map<string, ProjectVisualSource> | undefined;
	let trackByClip: Map<string, ProjectVisualTrack> | undefined;
	return {
		clip: (id: string) => (clips ??= indexById(project.clips)).get(id) ?? null,
		source: (id: string) => (sources ??= indexById(project.sources)).get(id) ?? null,
		track: (id: string) => (trackByClip ??= indexTrackMembership(project.tracks)).get(id) ?? null,
	};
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
