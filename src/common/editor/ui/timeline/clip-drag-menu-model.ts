/* SPDX-License-Identifier: AGPL-3.0-only */

import { collectClipTransformIds } from '../../commands/clip-basic-runtime.js';

interface ClipDragMenuItem {
	readonly id?: string;
	readonly label: string;
	readonly shortcut?: string;
	readonly disabled?: boolean;
	readonly items?: readonly ClipDragMenuItem[];
	onClick?(): unknown;
}

interface ClipDragMenuInput {
	readonly project: Readonly<{
		tracks: readonly Readonly<{ id: string; name: string; type: string; clipIds?: readonly string[]; locked?: boolean }>[];
		clips: readonly Readonly<{ id: string; kind: string }>[];
	}>;
	readonly clipId: string | null | undefined;
	readonly blocked: boolean;
	readonly copy: Readonly<{ selectTrackClips: string; moveClipPreserveTime: string }>;
	select(clipIds: readonly string[], trackId: string): unknown;
	move(clipId: string, trackId: string): unknown;
}

/** Menu equivalents for whole-track and time-preserving header drags. */
export function createClipDragMenuItems(input: ClipDragMenuInput): readonly ClipDragMenuItem[] {
	const clip = input.project.clips.find((item) => item.id === input.clipId);
	if (!clip) return [];
	const tracks = input.project.tracks.filter(track => track.type !== 'label' && Array.isArray(track.clipIds));
	const sourceIndex = tracks.findIndex(track => track.clipIds?.includes(clip.id));
	const source = tracks[sourceIndex];
	if (!source?.clipIds) return [];
	const selectedIds = new Set(collectClipTransformIds(input.project, clip.id));
	const movingIndices = tracks.flatMap((track, index) => {
		const matched = track.clipIds?.filter(id => selectedIds.delete(id));
		return matched?.length ? [index] : [];
	});
	const destinationType = ['image', 'still', 'generator'].includes(clip.kind) ? 'video' : clip.kind;
	const moveBlocked = input.blocked || selectedIds.size > 0 || movingIndices.some(index => tracks[index]?.locked === true);
	const moveItems = tracks.flatMap((track, index) => {
		if (index === sourceIndex || track.type !== destinationType) return [];
		const delta = index - sourceIndex;
		const disabled = moveBlocked || movingIndices.some(movingIndex => {
			const target = tracks[movingIndex + delta];
			return !target || target.locked === true || target.type !== tracks[movingIndex]?.type;
		});
		return [{
			id: `clip-move-preserve-time-${encodeURIComponent(track.id)}`,
			label: track.name,
			disabled,
			...(!disabled ? { onClick: () => input.move(clip.id, track.id) } : {}),
		}];
	});
	return [{
		id: 'clip-select-track-clips',
		label: input.copy.selectTrackClips,
		shortcut: 'Shift+drag',
		disabled: input.blocked,
		onClick: () => input.select(source.clipIds ?? [], source.id),
	}, {
		id: 'clip-move-preserve-time',
		label: input.copy.moveClipPreserveTime,
		disabled: moveItems.every(item => item.disabled),
		items: moveItems,
	}];
}
