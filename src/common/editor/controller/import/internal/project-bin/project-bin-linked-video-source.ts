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

export function sameVideoSource(current: ProjectBinLinkedVideoRelinkSource | null, source: VideoSource): boolean {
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

export function compoundVideoSource(
	project: ProjectBinLinkedVideoRelinkProject,
	clipId: string,
	required: boolean,
): VideoSource | null {
	const clips = Array.isArray(project.projectBin?.clips) ? project.projectBin.clips : [];
	const selected = clips.find((clip) => clip.id === clipId);
	if (!selected) {
		if (required) throw new Error('The Project Bin item is unavailable.');
		return null;
	}
	const itemClips = selected.binItemId
		? clips.filter((clip) => clip.binItemId === selected.binItemId)
		: [selected];
	const sourceById = new Map(project.sources.map((source) => [source.id, source]));
	const videos = new Map<string, VideoSource>();
	for (const clip of itemClips) {
		const source = sourceById.get(clip.sourceId);
		if (source?.kind === 'video') videos.set(source.id, source as VideoSource);
	}
	if (videos.size !== 1) {
		if (required) {
			throw new Error('The Project Bin item must contain exactly one video source to relink.');
		}
		return null;
	}
	return [...videos.values()][0] as VideoSource;
}

export function itemHasAudioMember(
	project: ProjectBinLinkedVideoRelinkProject,
	clipId: string,
): boolean {
	const clips = Array.isArray(project.projectBin?.clips) ? project.projectBin.clips : [];
	const selected = clips.find((clip) => clip.id === clipId);
	if (!selected) return false;
	const itemClips = selected.binItemId
		? clips.filter((clip) => clip.binItemId === selected.binItemId)
		: [selected];
	const sourceById = new Map(project.sources.map((source) => [source.id, source]));
	return itemClips.some((clip) => sourceById.get(clip.sourceId)?.kind === 'audio');
}
