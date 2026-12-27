/* SPDX-License-Identifier: AGPL-3.0-only */

interface ProjectBinLinkedAudioRelinkSource {
	readonly id: string;
	readonly kind?: string;
	readonly storageKey?: string | null;
	readonly mimeType?: string;
	readonly frameCount?: number;
	readonly channelCount?: number;
	readonly sampleRate?: number;
	readonly originalSampleRate?: number;
}

interface ProjectBinLinkedAudioRelinkClip {
	readonly id: string;
	readonly sourceId: string;
	readonly binItemId?: string | null;
}

export interface ProjectBinLinkedAudioRelinkProject {
	readonly id: string;
	readonly revision: number;
	readonly sources: readonly ProjectBinLinkedAudioRelinkSource[];
	readonly projectBin?: Readonly<{
		readonly clips?: readonly ProjectBinLinkedAudioRelinkClip[];
	}>;
}

export type AudioSource = ProjectBinLinkedAudioRelinkSource & Readonly<{
	kind: 'audio';
	storageKey: string;
	mimeType: string;
	frameCount: number;
	channelCount: number;
	sampleRate: number;
	originalSampleRate: number;
}>;

export function compoundAudioSource(
	project: ProjectBinLinkedAudioRelinkProject,
	clipId: string,
	required: true,
): AudioSource;
export function compoundAudioSource(
	project: ProjectBinLinkedAudioRelinkProject,
	clipId: string,
	required: false,
): AudioSource | null;
export function compoundAudioSource(
	project: ProjectBinLinkedAudioRelinkProject,
	clipId: string,
	required: boolean,
): AudioSource | null {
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
	const audioSources = new Map<string, AudioSource>();
	for (const clip of itemClips) {
		const source = sourceById.get(clip.sourceId);
		if (source?.kind === 'audio') audioSources.set(source.id, source as AudioSource);
	}
	if (audioSources.size !== 1) {
		if (required) {
			throw new Error('The Project Bin item must contain exactly one audio source to relink.');
		}
		return null;
	}
	return [...audioSources.values()][0] as AudioSource;
}
