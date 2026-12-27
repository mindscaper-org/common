/* SPDX-License-Identifier: AGPL-3.0-only */

interface ProjectBinLinkedVideoRelinkSource {
	readonly id: string;
	readonly kind?: string;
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
