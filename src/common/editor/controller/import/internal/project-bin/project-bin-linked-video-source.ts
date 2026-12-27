/* SPDX-License-Identifier: AGPL-3.0-only */

interface ProjectBinLinkedVideoRelinkSource {
	readonly id: string;
	readonly kind?: string;
	readonly storageKey?: string | null;
	readonly mimeType?: string;
	readonly hasAudio?: boolean;
	readonly width?: number;
	readonly height?: number;
	readonly sampleFrameCount?: number;
	readonly sampleRate?: number;
}

interface ProjectBinLinkedVideoRelinkClip {
	readonly id: string;
	readonly sourceId: string;
	readonly binItemId?: string | null;
}

export interface ProjectBinLinkedVideoRelinkProject {
	readonly id: string;
	readonly sources: readonly ProjectBinLinkedVideoRelinkSource[];
	readonly projectBin?: Readonly<{ readonly clips?: readonly ProjectBinLinkedVideoRelinkClip[] }>;
}

export type VideoSource = ProjectBinLinkedVideoRelinkSource & Readonly<{ kind: 'video' }>;

interface CompoundVideoItem {
	readonly source: VideoSource;
	readonly hasAudioMember: boolean;
}

export function sameVideoSource(current: ProjectBinLinkedVideoRelinkSource | undefined, source: VideoSource): boolean {
	return current?.kind === 'video' && current.id === source.id
		&& (current.storageKey || current.id) === (source.storageKey || source.id)
		&& current.width === source.width && current.height === source.height && current.hasAudio === source.hasAudio
		&& current.sampleFrameCount === source.sampleFrameCount && current.sampleRate === source.sampleRate
		&& current.mimeType === source.mimeType;
}

export function projectOwnsVideoSource(project: ProjectBinLinkedVideoRelinkProject, source: VideoSource): boolean {
	for (let index = project.sources.length - 1; index >= 0; index--) {
		const current = project.sources[index]!;
		if (current.id === source.id) return sameVideoSource(current, source);
	}
	return false;
}

export function compoundVideoItem(
	project: ProjectBinLinkedVideoRelinkProject,
	clipId: string,
	required: true,
): CompoundVideoItem;
export function compoundVideoItem(
	project: ProjectBinLinkedVideoRelinkProject,
	clipId: string,
	required: false,
): CompoundVideoItem | null;
export function compoundVideoItem(
	project: ProjectBinLinkedVideoRelinkProject,
	clipId: string,
	required: boolean,
): CompoundVideoItem | null {
	const clips = Array.isArray(project.projectBin?.clips) ? project.projectBin.clips : [];
	const selected = clips.find((clip) => clip.id === clipId);
	if (!selected) {
		if (required) throw new Error('The Project Bin item is unavailable.');
		return null;
	}
	const sourceIds = new Set([selected.sourceId]);
	if (selected.binItemId) {
		for (const clip of clips) {
			if (clip.binItemId === selected.binItemId) sourceIds.add(clip.sourceId);
		}
	}
	let video: VideoSource | null = null;
	let hasAudioMember = false;
	// Consume only the selected source IDs, taking the last record for each ID.
	for (let index = project.sources.length - 1; index >= 0 && sourceIds.size > 0; index--) {
		const source = project.sources[index]!;
		if (!sourceIds.delete(source.id)) continue;
		if (source.kind === 'audio') hasAudioMember = true;
		if (source.kind !== 'video') continue;
		if (video) {
			video = null;
			break;
		}
		video = source as VideoSource;
	}
	if (!video && required) throw new Error('The Project Bin item must contain exactly one video source to relink.');
	return video ? { source: video, hasAudioMember } : null;
}

export function requireMatchingVideoItem(
	project: ProjectBinLinkedVideoRelinkProject,
	projectId: string,
	clipId: string,
	source: VideoSource,
): CompoundVideoItem {
	const item = project.id === projectId ? compoundVideoItem(project, clipId, false) : null;
	if (!item || !sameVideoSource(item.source, source)) {
		throw new DOMException('The linked-video relink item changed.', 'AbortError');
	}
	return item;
}
